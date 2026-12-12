import type { PluginHandlerContext, PluginHookAgent, PluginNotifications, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  type BotAgentMeta,
  type BotWorkspaceMeta,
  type OrphanCleanupPrompt,
  type OrphanSubagent,
  HOMEBOT_PARENT_KEY,
  botMetaOf,
  botParentMetaOf,
} from "../shared/rpc";
import { listWorkspaces } from "./bots";
import { botLabel, readMarker } from "./home";

type PaseoApi = PluginHandlerContext["paseo"];
type ListedAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
type Subscriber = (event: { prompts: OrphanCleanupPrompt[] }) => Promise<void>;

const MAX_PENDING_PROMPTS = 20;

let notifications: PluginNotifications | null = null;
const childrenByParent = new Map<string, Set<string>>();
const pendingPrompts = new Map<string, OrphanCleanupPrompt>();
const subscribers = new Set<Subscriber>();

export function setOrphanNotifications(n: PluginNotifications | null) {
  notifications = n;
}

export function currentOrphanPrompts(): OrphanCleanupPrompt[] {
  return [...pendingPrompts.values()].sort((a, b) => a.createdAt - b.createdAt);
}

function broadcast() {
  const payload = { prompts: currentOrphanPrompts() };
  for (const push of subscribers) {
    void push(payload).catch(() => {});
  }
}

function trackChild(parentAgentId: string, childAgentId: string) {
  let set = childrenByParent.get(parentAgentId);
  if (!set) {
    set = new Set<string>();
    childrenByParent.set(parentAgentId, set);
  }
  set.add(childAgentId);
}

/**
 * Records parent→child lineage on `agent.create.after` whenever a newly created non-background agent
 * has a parent belonging to an interactive bot chat. Persists to child agent metadata (which survives
 * Paseo's cross-workspace detach and daemon restarts) and an in-memory fallback map.
 */
export async function recordBotChild(
  paseo: PaseoApi,
  agent: Pick<PluginHookAgent, "id" | "parentAgentId" | "background"> & { workspaceId?: string | null },
  fallbackParentId?: string | null,
): Promise<boolean> {
  if (agent.background) return false;
  const parentId = agent.parentAgentId ?? fallbackParentId ?? null;
  if (!parentId || parentId === agent.id) return false;

  const parentRes = await paseo.agents.ref(parentId).refresh();
  const parentHb = botMetaOf(parentRes?.agent.metadata);
  if (!parentHb || parentHb.role === "scheduled") return false;
  // Same-workspace children are already cascade-archived by Paseo itself; only track cross-workspace children.
  if (parentRes?.agent.workspaceId && agent.workspaceId && parentRes.agent.workspaceId === agent.workspaceId) {
    return false;
  }

  trackChild(parentId, agent.id);
  const patch: Record<string, JsonValue> = {
    [HOMEBOT_PARENT_KEY]: { parentAgentId: parentId, botId: parentHb.botId },
  };
  await paseo.agents
    .ref(agent.id)
    .setMetadata(patch)
    .catch((error) => console.error("[homebot] record child lineage metadata failed:", String(error)));
  return true;
}

async function listActiveAgents(paseo: PaseoApi): Promise<ListedAgent[]> {
  const all: ListedAgent[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const res = await paseo.agents.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const { agent } of res.entries) {
      if (!agent.archivedAt && !agent.background) all.push(agent);
    }
    cursor = res.pageInfo?.nextCursor ?? undefined;
    if (!cursor) break;
  }
  return all;
}

function toOrphanSubagent(agent: ListedAgent, workspaceNames: Map<string, string>): OrphanSubagent {
  const workspaceId = agent.workspaceId ?? null;
  const workspaceName = (workspaceId ? workspaceNames.get(workspaceId) : null) ?? (agent.cwd ? basename(agent.cwd) : null);
  const running =
    agent.status === "running" ||
    agent.status === "initializing" ||
    (agent.backgroundWork?.count ?? 0) > 0;
  return {
    id: agent.id,
    title: agent.title?.trim() || agent.id.slice(0, 8),
    status: agent.status,
    workspaceId,
    workspaceName,
    cwd: agent.cwd,
    humanTouched: agent.lastUserMessageAt !== null && agent.lastUserMessageAt !== undefined,
    running,
  };
}

/**
 * Called on `agent.archive.after` for interactive bot chats (`main`, `previous`, `side`, `worker`).
 * Finds any still-unarchived subagents spawned by the archived chat using durable `homebotParent`
 * metadata, in-memory lineage, and Paseo's `paseo.parent-agent-id` label as fallback.
 */
export async function checkOrphanSubagents(
  paseo: PaseoApi,
  agent: Pick<PluginHookAgent, "id" | "title" | "background"> & { workspaceId?: string | null },
  hb: BotWorkspaceMeta & Partial<BotAgentMeta>,
): Promise<OrphanCleanupPrompt | null> {
  if (agent.background || hb.role === "scheduled") return null;

  const tracked = childrenByParent.get(agent.id);
  childrenByParent.delete(agent.id);

  const active = await listActiveAgents(paseo);
  const matched = active.filter((candidate) => {
    if (candidate.id === agent.id) return false;
    // Paseo cascade-archives same-workspace children itself; ignore them to avoid racing and false prompts.
    if (agent.workspaceId && candidate.workspaceId === agent.workspaceId) return false;
    if (botParentMetaOf(candidate.metadata)?.parentAgentId === agent.id) return true;
    if (candidate.labels?.["paseo.parent-agent-id"] === agent.id) return true;
    return tracked?.has(candidate.id) ?? false;
  });

  if (matched.length === 0) return null;

  const workspaces = await listWorkspaces(paseo).catch(() => []);
  const workspaceNames = new Map<string, string>();
  for (const ws of workspaces) workspaceNames.set(ws.id, ws.title ?? ws.name);

  const subagents = matched.map((a) => toOrphanSubagent(a, workspaceNames));
  const marker = readMarker(hb.home);
  const botName = marker ? botLabel(marker) : "Bot";
  const archivedAgentTitle = agent.title?.trim() || `${botName} chat`;

  // Replace any older prompt for the same archived chat so duplicate hook fires stay idempotent.
  for (const [id, existing] of pendingPrompts) {
    if (existing.archivedAgentId === agent.id) pendingPrompts.delete(id);
  }
  while (pendingPrompts.size >= MAX_PENDING_PROMPTS) {
    const oldest = pendingPrompts.keys().next().value;
    if (!oldest) break;
    pendingPrompts.delete(oldest);
  }

  const prompt: OrphanCleanupPrompt = {
    id: randomUUID(),
    archivedAgentId: agent.id,
    archivedAgentTitle,
    archivedAgentRole: hb.role ?? "side",
    botId: hb.botId,
    botName,
    createdAt: Date.now(),
    subagents,
  };
  pendingPrompts.set(prompt.id, prompt);
  broadcast();

  if (subscribers.size === 0 && notifications) {
    const count = subagents.length;
    const noun = count === 1 ? "subagent" : "subagents";
    void notifications
      .send({
        title: botName,
        body: `${count} ${noun} still active after archiving "${archivedAgentTitle}"`,
        open: { type: "agent", agentId: subagents[0]!.id },
      })
      .catch((error) => console.error("[homebot] orphan notify failed:", String(error)));
  }

  return prompt;
}

/** Subscription handler for `bot.orphans.watch`: pushes current prompts immediately and on every change. */
export function watchOrphanPrompts(
  _input: Record<string, never>,
  { push, signal }: PluginSubscriptionContext<{ prompts: OrphanCleanupPrompt[] }>,
) {
  subscribers.add(push);
  signal.addEventListener(
    "abort",
    () => {
      subscribers.delete(push);
    },
    { once: true },
  );
  void push({ prompts: currentOrphanPrompts() }).catch(() => {});
}

/** Archives all (or a selected subset) of the leftover subagents for a pending prompt. */
export async function archiveOrphans(paseo: PaseoApi, promptId: string, agentIds?: string[]) {
  const prompt = pendingPrompts.get(promptId);
  if (!prompt) return { archived: 0, skipped: 0, failed: [] as Array<{ id: string; error: string }> };

  const allowed = new Set(prompt.subagents.map((s) => s.id));
  const targets = agentIds ? agentIds.filter((id) => allowed.has(id)) : [...allowed];

  let archived = 0;
  let skipped = 0;
  const failed: Array<{ id: string; error: string }> = [];
  const failedIds = new Set<string>();

  for (const id of targets) {
    const ref = paseo.agents.ref(id);
    const current = await ref.refresh().catch(() => null);
    if (current?.agent.archivedAt) {
      skipped++;
      continue;
    }
    try {
      await ref.archive();
      archived++;
    } catch (error) {
      failedIds.add(id);
      failed.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  if (failed.length === 0) {
    pendingPrompts.delete(promptId);
  } else {
    pendingPrompts.set(promptId, {
      ...prompt,
      subagents: prompt.subagents.filter((s) => failedIds.has(s.id)),
    });
  }
  broadcast();
  return { archived, skipped, failed };
}

export function buildCleanupPrompt(prompt: OrphanCleanupPrompt): string {
  const lines = prompt.subagents.map((s) => {
    const flags = [s.running ? "running" : null, s.humanTouched ? "human-replied" : null].filter(Boolean);
    const where = s.workspaceName ? `${s.workspaceName} (${s.cwd})` : s.cwd;
    const tag = flags.length ? `, ${flags.join(", ")}` : "";
    return `- "${s.title}" (${s.id}, ${where}, ${s.status}${tag})`;
  });
  return [
    `This chat was archived, leaving ${prompt.subagents.length} unarchived subagent${prompt.subagents.length === 1 ? "" : "s"}:`,
    ...lines,
    "",
    "Please review and clean up the subagents and any temporary workspaces you created for them.",
  ].join("\n");
}

/**
 * Restores the archived bot chat by sending it a cleanup prompt (`@getpaseo/client` has no standalone
 * `unarchive` RPC; `send()` delivers `send_agent_message_request`, which wakes/unarchives the chat).
 * Closes the prompt immediately so resuming a slow provider session (~10-15s) does not freeze the modal;
 * if `send()` fails, the prompt is put back and broadcast so the user can retry, archive, or dismiss.
 */
export async function restoreAndCleanupOrphans(paseo: PaseoApi, promptId: string) {
  const prompt = pendingPrompts.get(promptId);
  if (!prompt) throw new Error("Cleanup prompt is no longer pending");
  pendingPrompts.delete(promptId);
  broadcast();
  const text = buildCleanupPrompt(prompt);
  void paseo.agents
    .ref(prompt.archivedAgentId)
    .send(text)
    .catch((error) => {
      console.error("[homebot] restore & cleanup send failed:", String(error));
      pendingPrompts.set(prompt.id, prompt);
      broadcast();
    });
  return { ok: true as const, agentId: prompt.archivedAgentId };
}

/** Dismisses a pending cleanup prompt across all connected clients without touching any subagents. */
export function dismissOrphanPrompt(promptId: string) {
  if (pendingPrompts.delete(promptId)) broadcast();
  return { ok: true as const };
}

/** Clears in-memory subscribers and state on plugin unload or between tests. */
export function clearOrphans() {
  subscribers.clear();
  pendingPrompts.clear();
  childrenByParent.clear();
}

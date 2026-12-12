import type { PluginHandlerContext, PluginHookAgent, PluginNotifications, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  type BotAgentMeta,
  type BotWorkspaceMeta,
  type OrphanCleanupPrompt,
  type OrphanRestoredEvent,
  type OrphanSubagent,
  HOMEBOT_PARENT_KEY,
  botMetaOf,
  botParentMetaOf,
} from "../shared/rpc";
import { findBot, listWorkspaces, withLock } from "./bots";
import { botLabel, readMarker } from "./home";

type PaseoApi = PluginHandlerContext["paseo"];
type ListedAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
type WatchEvent = { prompts: OrphanCleanupPrompt[]; restored?: OrphanRestoredEvent };
type Subscriber = (event: WatchEvent) => Promise<void>;

const MAX_PENDING_PROMPTS = 20;
const MAX_TRACKED_PARENTS = 500;
const MAX_DISMISSED_IDS = 200;
const MAX_AGENT_LIST_PAGES = 10;

let notifications: PluginNotifications | null = null;
/** In-memory fallback lineage (only retained while `setMetadata` is in-flight or if `setMetadata` fails). */
const childrenByParent = new Map<string, Set<string>>();
/** In-flight `recordBotChild` promises per parent so `checkOrphanSubagents` waits for them. */
const pendingRecordsByParent = new Map<string, Set<Promise<unknown>>>();
/** Serializes concurrent `checkOrphanSubagents` runs for the same archived parent. */
const checkingByParent = new Map<string, Promise<OrphanCleanupPrompt | null>>();
const pendingPrompts = new Map<string, OrphanCleanupPrompt>();
/** Prompts currently executing an archive/restore/dismiss action (mutual exclusion across clients). */
const inFlightPrompts = new Set<string>();
const dismissedPromptIds = new Set<string>();
const subscribers = new Set<Subscriber>();
let stateGeneration = 0;

export function setOrphanNotifications(n: PluginNotifications | null) {
  notifications = n;
}

export function currentOrphanPrompts(): OrphanCleanupPrompt[] {
  return [...pendingPrompts.values()].sort((a, b) => a.createdAt - b.createdAt);
}

function broadcast(restored?: OrphanRestoredEvent) {
  const payload: WatchEvent = restored
    ? { prompts: currentOrphanPrompts(), restored }
    : { prompts: currentOrphanPrompts() };
  for (const push of subscribers) {
    void push(payload).catch(() => {});
  }
}

function trackChild(parentAgentId: string, childAgentId: string) {
  let set = childrenByParent.get(parentAgentId);
  if (!set) {
    while (childrenByParent.size >= MAX_TRACKED_PARENTS) {
      const oldest = childrenByParent.keys().next().value;
      if (!oldest) break;
      childrenByParent.delete(oldest);
    }
    set = new Set<string>();
    childrenByParent.set(parentAgentId, set);
  }
  set.add(childAgentId);
}

function untrackChild(parentAgentId: string, childAgentId: string) {
  const set = childrenByParent.get(parentAgentId);
  if (!set) return;
  set.delete(childAgentId);
  if (set.size === 0) childrenByParent.delete(parentAgentId);
}

/** Removes an archived child ID from any in-memory fallback parent bucket. */
export function forgetChild(childAgentId: string) {
  for (const [parentId, set] of childrenByParent) {
    if (set.delete(childAgentId) && set.size === 0) {
      childrenByParent.delete(parentId);
    }
  }
}

function recordDismissed(promptId: string) {
  dismissedPromptIds.add(promptId);
  while (dismissedPromptIds.size > MAX_DISMISSED_IDS) {
    const oldest = dismissedPromptIds.values().next().value;
    if (!oldest) break;
    dismissedPromptIds.delete(oldest);
  }
}

function enqueuePrompt(prompt: OrphanCleanupPrompt) {
  for (const [id, existing] of pendingPrompts) {
    if (existing.archivedAgentId === prompt.archivedAgentId) pendingPrompts.delete(id);
  }
  while (pendingPrompts.size >= MAX_PENDING_PROMPTS) {
    const oldest = pendingPrompts.keys().next().value;
    if (!oldest) break;
    pendingPrompts.delete(oldest);
  }
  pendingPrompts.set(prompt.id, prompt);
}

function isScheduledAgent(
  labels: Readonly<Record<string, string>> | undefined,
  hb: (BotWorkspaceMeta & Partial<BotAgentMeta>) | null | undefined,
): boolean {
  return hb?.role === "scheduled" || Boolean(labels?.["paseo.schedule-id"]);
}

function isRunningAgent(agent: Pick<ListedAgent, "status" | "backgroundWork">): boolean {
  return (
    agent.status === "running" ||
    agent.status === "initializing" ||
    (agent.backgroundWork?.count ?? 0) > 0
  );
}

function isHumanTouchedAgent(agent: Pick<ListedAgent, "lastUserMessageAt">): boolean {
  return agent.lastUserMessageAt !== null && agent.lastUserMessageAt !== undefined;
}

function isProtectedBotAgent(
  agent: Pick<ListedAgent, "metadata" | "labels">,
  expectedBotId: string,
): boolean {
  if (agent.labels?.["paseo.schedule-id"]) return true;
  const hb = botMetaOf(agent.metadata);
  if (!hb) return false;
  if (hb.botId !== expectedBotId) return true;
  return hb.role === "main" || hb.role === "scheduled";
}

function isOwnedCandidate(
  candidate: Pick<ListedAgent, "id" | "metadata" | "labels">,
  parentAgentId: string,
  botId: string,
  tracked: Set<string> | undefined,
): boolean {
  if (candidate.id === parentAgentId) return false;
  // Explicit Paseo parent label pointing to a DIFFERENT parent overrides any stale homebotParent metadata.
  const labelParent = candidate.labels?.["paseo.parent-agent-id"];
  if (labelParent && labelParent !== parentAgentId) return false;

  const parentMeta = botParentMetaOf(candidate.metadata);
  if (parentMeta && parentMeta.parentAgentId === parentAgentId && parentMeta.botId === botId) return true;
  if (labelParent === parentAgentId) return true;
  return tracked?.has(candidate.id) ?? false;
}

/**
 * Records parent→child lineage on `agent.create.after` whenever a newly created non-background
 * cross-workspace agent has a parent belonging to an interactive bot chat. Persists to child agent
 * metadata (surviving Paseo's cross-workspace detach and daemon restarts), keeps an in-memory
 * fallback only while `setMetadata` is in-flight or fails, and triggers a compensating orphan check
 * if the parent was already archived while creation was racing.
 */
export async function recordBotChild(
  paseo: PaseoApi,
  agent: Pick<PluginHookAgent, "id" | "parentAgentId" | "background"> & { workspaceId?: string | null },
  fallbackParentId?: string | null,
): Promise<boolean> {
  if (agent.background) return false;
  const parentId = agent.parentAgentId ?? fallbackParentId ?? null;
  if (!parentId || parentId === agent.id) return false;

  let compensatingParent: {
    agent: Pick<PluginHookAgent, "id" | "title" | "background"> & {
      workspaceId?: string | null;
      labels?: Readonly<Record<string, string>>;
    };
    hb: BotWorkspaceMeta & Partial<BotAgentMeta>;
  } | null = null;

  const work = (async (): Promise<boolean> => {
    const parentRes = await paseo.agents.ref(parentId).refresh();
    const parentAgent = parentRes?.agent;
    const parentHb = botMetaOf(parentAgent?.metadata);
    if (!parentAgent || !parentHb || isScheduledAgent(parentAgent.labels, parentHb)) return false;
    // Same-workspace children are already cascade-archived by Paseo itself; only track cross-workspace children.
    if (parentAgent.workspaceId && agent.workspaceId && parentAgent.workspaceId === agent.workspaceId) {
      return false;
    }

    trackChild(parentId, agent.id);
    const patch: Record<string, JsonValue> = {
      [HOMEBOT_PARENT_KEY]: { parentAgentId: parentId, botId: parentHb.botId },
    };
    try {
      await paseo.agents.ref(agent.id).setMetadata(patch);
      // Durable metadata persisted; remove from bounded in-memory fallback map.
      untrackChild(parentId, agent.id);
    } catch (error) {
      console.error("[homebot] record child lineage metadata failed:", String(error));
    }

    // Re-check if parent was archived before/during lineage write so we don't miss it in a create/archive race.
    const latestParent =
      (parentAgent.archivedAt ? parentAgent : (await paseo.agents.ref(parentId).refresh().catch(() => null))?.agent) ??
      parentAgent;
    if (latestParent.archivedAt && !latestParent.background && !isScheduledAgent(latestParent.labels, parentHb)) {
      compensatingParent = {
        agent: {
          id: latestParent.id,
          title: latestParent.title ?? null,
          background: Boolean(latestParent.background),
          workspaceId: latestParent.workspaceId ?? null,
          labels: latestParent.labels,
        },
        hb: parentHb,
      };
    }
    return true;
  })();

  let set = pendingRecordsByParent.get(parentId);
  if (!set) {
    set = new Set();
    pendingRecordsByParent.set(parentId, set);
  }
  set.add(work);

  try {
    return await work;
  } finally {
    set.delete(work);
    if (set.size === 0) pendingRecordsByParent.delete(parentId);
    if (compensatingParent) {
      const { agent: pAgent, hb: pHb } = compensatingParent;
      void checkOrphanSubagents(paseo, pAgent, pHb).catch((error) =>
        console.error("[homebot] compensating orphan check failed:", String(error)),
      );
    }
  }
}

async function listActiveAgents(paseo: PaseoApi): Promise<ListedAgent[]> {
  const all: ListedAgent[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_AGENT_LIST_PAGES; page++) {
    const res = await paseo.agents.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const { agent } of res.entries) {
      if (!agent.archivedAt && !agent.background) all.push(agent);
    }
    const next = res.pageInfo?.nextCursor ?? undefined;
    if (!next) {
      cursor = undefined;
      break;
    }
    if (seenCursors.has(next)) {
      console.warn("[homebot] listActiveAgents repeated pagination cursor; stopping");
      cursor = undefined;
      break;
    }
    seenCursors.add(next);
    cursor = next;
  }
  if (cursor) {
    console.warn(`[homebot] listActiveAgents hit ${MAX_AGENT_LIST_PAGES}-page cap; some active agents may not be scanned`);
  }
  return all;
}

function toOrphanSubagent(
  agent: Pick<ListedAgent, "id" | "title" | "status" | "workspaceId" | "cwd" | "lastUserMessageAt" | "backgroundWork">,
  workspaceNames: Map<string, string>,
  fallbackWorkspaceName?: string | null,
): OrphanSubagent {
  const workspaceId = agent.workspaceId ?? null;
  const workspaceName =
    (workspaceId ? workspaceNames.get(workspaceId) : null) ??
    fallbackWorkspaceName ??
    (agent.cwd ? basename(agent.cwd) : null);
  return {
    id: agent.id,
    title: agent.title?.trim() || agent.id.slice(0, 8),
    status: agent.status,
    workspaceId,
    workspaceName,
    cwd: agent.cwd,
    humanTouched: isHumanTouchedAgent(agent),
    running: isRunningAgent(agent),
  };
}

/**
 * Called on `agent.archive.after` for interactive bot chats (`main`, `previous`, `side`, `worker`).
 * Waits for any in-flight `recordBotChild` writes for this parent, then scans active cross-workspace
 * subagents using durable `homebotParent` metadata, Paseo's `paseo.parent-agent-id` label, and the
 * in-memory fallback map.
 */
export function checkOrphanSubagents(
  paseo: PaseoApi,
  agent: Pick<PluginHookAgent, "id" | "title" | "background"> & {
    workspaceId?: string | null;
    labels?: Readonly<Record<string, string>>;
  },
  hb: BotWorkspaceMeta & Partial<BotAgentMeta>,
): Promise<OrphanCleanupPrompt | null> {
  const prev = checkingByParent.get(agent.id) ?? Promise.resolve(null);
  const run = prev
    .catch(() => null)
    .then(() => checkOrphanSubagentsInner(paseo, agent, hb));
  checkingByParent.set(agent.id, run);
  void run
    .finally(() => {
      if (checkingByParent.get(agent.id) === run) checkingByParent.delete(agent.id);
    })
    .catch(() => {});
  return run;
}

async function checkOrphanSubagentsInner(
  paseo: PaseoApi,
  agent: Pick<PluginHookAgent, "id" | "title" | "background"> & {
    workspaceId?: string | null;
    labels?: Readonly<Record<string, string>>;
  },
  hb: BotWorkspaceMeta & Partial<BotAgentMeta>,
): Promise<OrphanCleanupPrompt | null> {
  const gen = stateGeneration;
  if (agent.background || isScheduledAgent(agent.labels, hb)) return null;

  // Guard against a fast-archiving scheduled run whose role metadata was still "side" when archived.
  if (!agent.labels && (hb.role === "side" || !hb.role)) {
    const refreshed = await paseo.agents.ref(agent.id).refresh().catch(() => null);
    if (isScheduledAgent(refreshed?.agent.labels, hb)) return null;
  }

  // Wait for any in-flight recordBotChild calls for this parent before scanning.
  const inFlightRecords = pendingRecordsByParent.get(agent.id);
  if (inFlightRecords?.size) {
    await Promise.allSettled([...inFlightRecords]);
  }

  if (gen !== stateGeneration) return null;
  const active = await listActiveAgents(paseo);
  if (gen !== stateGeneration) return null;
  const tracked = childrenByParent.get(agent.id);
  const matched = active.filter((candidate) => {
    // Paseo cascade-archives same-workspace children itself; ignore them to avoid racing and false prompts.
    if (agent.workspaceId && candidate.workspaceId === agent.workspaceId) return false;
    if (isProtectedBotAgent(candidate, hb.botId)) return false;
    return isOwnedCandidate(candidate, agent.id, hb.botId, tracked);
  });
  // Only drop in-memory fallback entries after listActiveAgents succeeded.
  childrenByParent.delete(agent.id);

  if (matched.length === 0) return null;

  const workspaces = await listWorkspaces(paseo).catch(() => []);
  const workspaceNames = new Map<string, string>();
  for (const ws of workspaces) workspaceNames.set(ws.id, ws.title ?? ws.name);

  const subagents = matched.map((a) => toOrphanSubagent(a, workspaceNames));
  const marker = readMarker(hb.home);
  const botName = marker ? botLabel(marker) : "Bot";
  const archivedAgentTitle = agent.title?.trim() || `${botName} chat`;

  // If an identical prompt for this archivedAgentId is already pending, keep it instead of duplicating.
  const existing = [...pendingPrompts.values()].find((p) => p.archivedAgentId === agent.id);
  const nextIds = subagents.map((s) => s.id).sort().join(",");
  if (existing && existing.subagents.map((s) => s.id).sort().join(",") === nextIds) {
    return existing;
  }

  const prompt: OrphanCleanupPrompt = {
    id: randomUUID(),
    archivedAgentId: agent.id,
    archivedAgentTitle,
    archivedAgentRole: hb.role ?? "side",
    botId: hb.botId,
    botName,
    createdAt: Date.now(),
    lastError: null,
    subagents,
  };
  enqueuePrompt(prompt);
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
  { push, signal }: PluginSubscriptionContext<WatchEvent>,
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

/**
 * Archives all (or a selected subset) of the leftover subagents for a pending prompt.
 * Refreshes every target before archiving: refuses on refresh failure, rejects protected/reparented
 * agents, and in `idle-only` mode skips any subagent that became running or human-replied since the
 * modal opened (retaining its refreshed snapshot in the prompt for re-confirmation).
 */
export async function archiveOrphans(
  paseo: PaseoApi,
  promptId: string,
  agentIds?: string[],
  mode: "idle-only" | "all" = "all",
) {
  if (inFlightPrompts.has(promptId)) throw new Error("Action already in progress");
  const prompt = pendingPrompts.get(promptId);
  if (!prompt) return { archived: 0, skipped: 0, stale: 0, failed: [] as Array<{ id: string; error: string }> };

  inFlightPrompts.add(promptId);
  try {
    const byId = new Map(prompt.subagents.map((s) => [s.id, s]));
    const targets = agentIds ? agentIds.filter((id) => byId.has(id)) : [...byId.keys()];

    let archived = 0;
    let skipped = 0;
    let stale = 0;
    const failed: Array<{ id: string; error: string }> = [];
    const retained = new Map<string, OrphanSubagent>();

    for (const id of targets) {
      const snapshot = byId.get(id)!;
      const ref = paseo.agents.ref(id);
      const current = await ref.refresh().catch(() => null);
      if (!current) {
        retained.set(id, snapshot);
        failed.push({ id, error: "Could not refresh subagent state" });
        continue;
      }
      const live = current.agent;
      if (live.archivedAt) {
        skipped++;
        continue;
      }
      if (isProtectedBotAgent(live, prompt.botId)) {
        failed.push({ id, error: "Refused to archive protected bot agent" });
        continue;
      }
      const labelParent = live.labels?.["paseo.parent-agent-id"];
      if (labelParent && labelParent !== prompt.archivedAgentId) {
        failed.push({ id, error: "Subagent now belongs to another parent" });
        continue;
      }
      const parentMeta = botParentMetaOf(live.metadata);
      if (parentMeta && (parentMeta.parentAgentId !== prompt.archivedAgentId || parentMeta.botId !== prompt.botId)) {
        failed.push({ id, error: "Subagent lineage no longer matches this bot chat" });
        continue;
      }

      if (mode === "idle-only" && (isRunningAgent(live) || isHumanTouchedAgent(live))) {
        stale++;
        retained.set(
          id,
          toOrphanSubagent(live, new Map(), live.workspaceId === snapshot.workspaceId ? snapshot.workspaceName : null),
        );
        continue;
      }

      try {
        await ref.archive();
        archived++;
      } catch (error) {
        retained.set(id, snapshot);
        failed.push({ id, error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Only mutate pendingPrompts if this prompt wasn't dismissed or superseded while in flight.
    if (!dismissedPromptIds.has(promptId) && pendingPrompts.get(promptId) === prompt) {
      if (retained.size === 0) {
        pendingPrompts.delete(promptId);
      } else {
        const message =
          failed.length > 0
            ? `Could not archive ${failed.length} subagent${failed.length === 1 ? "" : "s"}: ${failed[0]!.error}`
            : stale > 0
              ? `${stale} subagent${stale === 1 ? " became" : "s became"} running or received a human reply and ${stale === 1 ? "was" : "were"} kept for review.`
              : null;
        pendingPrompts.set(promptId, {
          ...prompt,
          lastError: message,
          subagents: [...retained.values()],
        });
      }
      broadcast();
    }

    return { archived, skipped, stale, failed };
  } finally {
    inFlightPrompts.delete(promptId);
  }
}

function sanitizePromptField(value: string, maxLen: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

export function buildCleanupPrompt(prompt: OrphanCleanupPrompt): string {
  const lines = prompt.subagents.map((s) => {
    const flags = [s.running ? "running" : null, s.humanTouched ? "human-replied" : null].filter(Boolean);
    const title = sanitizePromptField(s.title, 120);
    const cwd = sanitizePromptField(s.cwd, 200);
    const ws = s.workspaceName ? sanitizePromptField(s.workspaceName, 80) : null;
    const where = ws ? `${ws} (${cwd})` : cwd;
    const tag = flags.length ? `, ${flags.join(", ")}` : "";
    return `- "${title}" (${s.id}, ${where}, ${s.status}${tag})`;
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
 * emits a `restored` event carrying `restoreId` once `send()` resolves so only the initiating client
 * opens the tab. If restoring a previously-`main` chat, demotes its metadata role to `previous` inside
 * `withLock(botId)` so the bot never ends up with two live `main` chats.
 */
export async function restoreAndCleanupOrphans(paseo: PaseoApi, promptId: string) {
  if (inFlightPrompts.has(promptId)) throw new Error("Action already in progress");
  const prompt = pendingPrompts.get(promptId);
  if (!prompt) throw new Error("Cleanup prompt is no longer pending");

  const restoreId = randomUUID();
  inFlightPrompts.add(promptId);
  pendingPrompts.delete(promptId);
  broadcast();

  const text = buildCleanupPrompt(prompt);
  void (async () => {
    try {
      if (prompt.archivedAgentRole === "main") {
        await withLock(prompt.botId, async () => {
          const bot = await findBot(paseo, prompt.botId).catch(() => null);
          if (bot && bot.meta.mainAgentId !== prompt.archivedAgentId) {
            await paseo.agents.ref(prompt.archivedAgentId).setMetadata({
              homebot: { botId: prompt.botId, home: bot.meta.home, role: "previous" },
            });
          }
        });
      }
      await paseo.agents.ref(prompt.archivedAgentId).send(text);
      broadcast({ restoreId, agentId: prompt.archivedAgentId, botId: prompt.botId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[homebot] restore & cleanup send failed:", message);
      const hasNewer = [...pendingPrompts.values()].some((p) => p.archivedAgentId === prompt.archivedAgentId);
      if (!dismissedPromptIds.has(prompt.id) && !hasNewer) {
        enqueuePrompt({ ...prompt, lastError: `Could not restore chat: ${message}` });
        broadcast();
      }
    } finally {
      inFlightPrompts.delete(promptId);
    }
  })();

  return { ok: true as const, agentId: prompt.archivedAgentId, restoreId };
}

/** Dismisses a pending cleanup prompt across all connected clients without touching any subagents. */
export function dismissOrphanPrompt(promptId: string) {
  if (inFlightPrompts.has(promptId)) throw new Error("Action already in progress");
  recordDismissed(promptId);
  if (pendingPrompts.delete(promptId)) broadcast();
  return { ok: true as const };
}

/** Clears in-memory subscribers and state on plugin unload or between tests. */
export function clearOrphans() {
  stateGeneration++;
  subscribers.clear();
  pendingPrompts.clear();
  childrenByParent.clear();
  pendingRecordsByParent.clear();
  checkingByParent.clear();
  inFlightPrompts.clear();
  dismissedPromptIds.clear();
}

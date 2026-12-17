import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type BotRole, botMetaOf } from "../shared/rpc";
import { type MainConfig, clearMainIfArchived, knownMainConfig, syncBots } from "./bots";
import { capture } from "./handle";
import { checkOrphanSubagents, recordBotChild } from "./orphans";
import { INDEX_BYTE_CAP, INDEX_LINE_CAP, indexHead } from "./memory-lines";
import { TIDY_KEY } from "./tidy";
import { type HomebotJson, MARKER, botLabel, canonical, mainProvider, readRegular, readMarker } from "./home";

/**
 * Every hook body runs inside safe(): a failure is logged and the hook returns "no change".
 * A failing bot hook gives a chat with no bot note, never a chat that cannot open.
 */
export function safe<A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) {
  return async (...args: A): Promise<R | undefined> => {
    try {
      return await fn(...args);
    } catch (error) {
      console.error(`[homebot] ${name} swallowed:`, error instanceof Error ? error.message : String(error));
      return undefined;
    }
  };
}

/**
 * Schedule runs and workers are created like side chats, and `agent.create.before` sees no labels;
 * Paseo's `paseo.schedule-id` and `paseo.parent-agent-id` labels tell them apart once the agent exists.
 */
function runRole(labels: Readonly<Record<string, string>> | undefined): BotRole | null {
  if (labels?.["paseo.schedule-id"]) return "scheduled";
  return labels?.["paseo.parent-agent-id"] ? "worker" : null;
}

const isClaude = (provider: string) => provider.split("/")[0] === "claude";

const ROLE_TEXT: Record<BotRole, string> = {
  main: "the bot's main chat",
  previous: "a retired main chat of the bot",
  side: "a side chat of the bot",
  scheduled: "a scheduled run of the bot",
  worker: "a worker started by another chat of the bot",
};

const MEMORY = [
  '- memory/MEMORY.md is your memory index: one short dated line per fact ("- YYYY-MM-DD <fact>"), details in memory/<topic>.md. Never store secrets. Memory is notes to consult; standing rules belong in SOUL.md.',
  "- When a fact changes or stops being true, edit or remove its line instead of adding a new one.",
].join("\n");
// Claude Code's auto memory would otherwise write one frontmatter file per memory.
const memoryRules = (provider: string) => (isClaude(provider) ? `${MEMORY}\n- This replaces Claude Code's auto-memory file format: topic files, no per-memory frontmatter files.` : MEMORY);

/** Workers follow the main chat. Before the plugin has resolved it (just after a start or an edit), the default model is left to the chat. */
function workerConfig(marker: HomebotJson | null): MainConfig {
  if (!marker) return { provider: "claude/<your exact model ID>", modeId: "auto" };
  const known = knownMainConfig(marker);
  if (known) return known;
  const id = mainProvider(marker);
  const modeId = marker.main.modeId ?? (id === "claude" ? "auto" : undefined);
  const thinkingOptionId = marker.main.thinkingOptionId;
  return { provider: `${id}/${marker.main.model || `<the default model list_models gives for ${id}>`}`, ...(modeId ? { modeId } : {}), ...(thinkingOptionId ? { thinkingOptionId } : {}) };
}

const settingsText = (w: MainConfig) => {
  const parts = [w.modeId && `modeId:"${w.modeId}"`, w.thinkingOptionId && `thinkingOptionId:"${w.thinkingOptionId}"`].filter(Boolean);
  return parts.length ? `settings {${parts.join(", ")}}` : "no settings";
};

const delegation = (w: MainConfig) => `Delegation (a "## Delegation" section in SOUL.md replaces this):
- You may start Paseo worker agents with create_agent. Hand off work that would keep you busy for long (shell work, many steps, several sources) so you stay free to talk; do small things yourself.
- Pick how to launch with list_profiles: the profile whose notes fit the task. If none fits or none exist, use your own setup: provider "${w.provider}", ${settingsText(w)}. Brief the worker with the goal, what done looks like and the paths involved, tell the owner what you started, and end your turn: its result comes back to you when it finishes.
- Answer the owner from that result and keep anything durable in memory yourself. Leave a worker's permission requests to the owner.`;

const SOUL_MAX = 20 * 1024;
// Claude Code loads the first 200 lines of the auto memory index; other harnesses get those, up to the index byte cap.
const MEMORY_MAX = 64 * 1024;

/** MEMORY.md for a harness without Claude Code's auto memory; topic files stay on disk, read on demand. */
function memoryIndex(home: string) {
  const text = readRegular(join(home, "memory", "MEMORY.md"), MEMORY_MAX);
  if (text === null) return "- memory/MEMORY.md was not loaded (missing or over 64 KB): read it before you rely on memory.";
  const { lines, cut } = indexHead(text);
  const note = cut ? `\n[Only the first ${lines.length} lines (at most ${INDEX_LINE_CAP} lines / ${INDEX_BYTE_CAP / 1024} KB) are shown; read the file for the rest.]` : "";
  return `Your memory index, memory/MEMORY.md, as it was when this chat opened:\n${lines.join("\n")}${note}`;
}
const ownDelegation = (home: string) => /^##\s+Delegation\b/m.test(readRegular(join(home, "SOUL.md"), SOUL_MAX) ?? "");

function rulesBlock(request: PluginSessionOpenRequest, hb: { home: string; role?: BotRole }) {
  const parts = roleRules(request, hb);
  // Claude Code loads memory itself (auto memory); any other harness gets the index from the plugin.
  return isClaude(request.provider) ? parts.join("\n") : [...parts, "", memoryIndex(hb.home)].join("\n");
}

function roleRules(request: PluginSessionOpenRequest, hb: { home: string; role?: BotRole }): string[] {
  const marker = readMarker(hb.home);
  const label = marker ? botLabel(marker) : "bot";
  // At the first open of a schedule run the stamp still says "side"; the labels already know.
  const role = runRole(request.labels) ?? hb.role ?? "side";
  const head = `[Bot ${label}] This chat is ${ROLE_TEXT[role]}. Home: ${hb.home}.`;
  if (role === "scheduled") {
    return [
      head,
      memoryRules(request.provider),
      "- Do the work yourself; do not start other agents (this chat is archived when the run ends).",
      "- If you hit a problem and found the fix, note it where the next run will read it: in the skill that guided this run (its notes), else in memory.",
      "- When nothing needs the owner's attention, reply exactly NO_REPLY.",
    ];
  }
  if (role === "worker") {
    return [
      head,
      "- Do the task in your brief. Leave SOUL.md and memory to the chat that started you.",
      '- End with the result first, or "blocked because X"; put long output in a file and name it.',
    ];
  }
  const rules = ownDelegation(hb.home) ? 'Delegation: follow the "## Delegation" section of SOUL.md.' : delegation(workerConfig(marker));
  return [head, memoryRules(request.provider), "", rules];
}

export function registerHooks(server: PluginServerContext) {
  // Stamp agents created in a bot home (native "New chat", CLI, any client, any provider) as side chats.
  server.addHook(
    "agent.create.before",
    safe("agent.create.before", async ({ request }) => {
      // A tidy-up's own conversation runs in the home too, but is no bot chat.
      if (botMetaOf(request.metadata) || request.metadata?.[TIDY_KEY]) return;
      const cwd = request.config.cwd;
      if (!cwd || !existsSync(join(cwd, MARKER))) return;
      const marker = readMarker(cwd);
      if (!marker) return;
      return {
        ...request,
        metadata: { ...request.metadata, homebot: { botId: marker.id, home: canonical(cwd), role: "side" } },
      };
    }),
  );

  // One rules block per interactive open, for any provider (also after a provider switch).
  server.addHook(
    "agent.open.before",
    safe("agent.open.before", async ({ request }) => {
      const hb = botMetaOf(request.metadata);
      if (!hb || request.purpose === "history") return;
      return {
        ...request,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), rulesBlock(request, hb)],
      };
    }),
  );

  // A main archived by hand: clear the pointers so the next ensureMain recreates the main.
  // Any interactive bot chat archived: check for still-unarchived subagents left behind (e.g. detached cross-workspace).
  server.addHook(
    "agent.archive.after",
    safe("agent.archive.after", async ({ agent }, { paseo }) => {
      if (agent.metadata?.[TIDY_KEY]) return;
      const hb = botMetaOf(agent.metadata);
      if (!hb) return;
      if (hb.role === "main" && agent.workspaceId) {
        void clearMainIfArchived(paseo, hb.botId, agent.workspaceId, agent.id).catch((error) =>
          console.error("[homebot] clear main failed:", String(error)),
        );
      }
      if (hb.role !== "scheduled") {
        void checkOrphanSubagents(paseo, agent, hb).catch((error) =>
          console.error("[homebot] orphan subagent check failed:", String(error)),
        );
      }
    }),
  );

  // A bot agent's turn may have redrawn icon.svg: copy it to the workspace (at most once a minute).
  server.addHook(
    "agent.turn.after",
    safe("agent.turn.after", async ({ agent }, { paseo }) => {
      capture(paseo);
      if (!botMetaOf(agent.metadata)) return;
      void syncBots(paseo, 60_000).catch((error) => console.error("[homebot] sync failed:", String(error)));
    }),
  );

  // A schedule run or a worker in the home: retag it, so it gets its own rules and the Bot panel can list runs.
  // Any subagent spawned by a bot chat (including cross-workspace): record durable lineage so archive cleanup survives detach.
  server.addHook(
    "agent.create.after",
    safe("agent.create.after", async ({ agent }, { paseo }) => {
      const hb = botMetaOf(agent.metadata);
      let labelParentId: string | null = null;
      if (hb && hb.role === "side") {
        const ref = paseo.agents.ref(agent.id);
        const labels = (await ref.refresh())?.agent.labels;
        labelParentId = labels?.["paseo.parent-agent-id"] ?? null;
        const role = runRole(labels);
        if (role) await ref.setMetadata({ homebot: { botId: hb.botId, home: hb.home, role } });
      }
      await recordBotChild(paseo, agent, labelParentId);
    }),
  );
}

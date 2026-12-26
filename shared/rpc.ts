import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { ICON_COLORS, ICON_GLYPHS } from "./icon";

const botRef = z.object({ botId: z.string() });
const created = z.object({ botId: z.string(), workspaceId: z.string(), mainAgentId: z.string() });

export const botCreateRpc = defineRpc({
  name: "bot.create",
  input: z.object({
    name: z.string().trim().min(1).max(64),
    parent: z.string().trim().optional(),
    // icon.svg; unset means the robot on a colour picked from the bot id.
    glyph: z.enum(ICON_GLYPHS).optional(),
    color: z.number().int().min(0).max(ICON_COLORS.length - 1).optional(),
    // The main chat's harness; unset means claude on its default model.
    provider: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    // The model's thinking option (effort); unset means the model's default.
    thinking: z.string().trim().min(1).optional(),
  }),
  output: created,
});

/** The harnesses this host can run (available and enabled), for the main chat pickers. */
export const providersRpc = defineRpc({
  name: "providers.list",
  input: z.object({}),
  output: z.array(z.object({ id: z.string(), label: z.string() })),
});

export const modelsRpc = defineRpc({
  name: "providers.models",
  input: z.object({ provider: z.string() }),
  output: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      isDefault: z.boolean(),
      legacy: z.boolean(),
      thinking: z.array(z.object({ id: z.string(), label: z.string() })),
      defaultThinking: z.string().nullable(),
    }),
  ),
});

/** A harness's permission modes, for the schedule editor; `unattended` marks the one Paseo flags for runs nobody watches. */
export const modesRpc = defineRpc({
  name: "providers.modes",
  input: z.object({ provider: z.string() }),
  /** `isDefault`: the mode Paseo starts the provider in when none is set. */
  output: z.array(z.object({ id: z.string(), label: z.string(), unattended: z.boolean(), isDefault: z.boolean().optional() })),
});

/** This host's agent profiles (Paseo's `daemon.agentProfiles`) with available providers, for the harness form's picker. */
export const profilesRpc = defineRpc({
  name: "providers.profiles",
  input: z.object({}),
  output: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      icon: z.string().nullable(),
      color: z.string().nullable(),
      provider: z.string(),
      model: z.string().nullable(),
      thinking: z.string().nullable(),
      modeId: z.string().nullable(),
      summary: z.string(),
    }),
  ),
});

/** The main chat's harness from homebot.json, and what Paseo resolves it to (or why it cannot). */
export const botMainRpc = defineRpc({
  name: "bot.main",
  input: botRef,
  output: z.object({
    provider: z.string(),
    model: z.string().nullable(),
    thinking: z.string().nullable(),
    /** The stored mode, or the one Homebot gives the provider when unset (Claude's `auto`); null is the provider's default. */
    modeId: z.string().nullable(),
    resolved: z.string().nullable(),
    resolvedThinking: z.string().nullable(),
    resolvedMode: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

/** Writes homebot.json's main after checking it; the next main chat (and workers, channel chats, tidy-ups) use it. */
export const botSetMainRpc = defineRpc({
  name: "bot.main.set",
  input: z.object({
    botId: z.string(),
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1).nullable(),
    thinking: z.string().trim().min(1).nullable().optional(),
    /** Omitted keeps the mode within the same provider; null is the provider's default (Claude's `auto`). */
    modeId: z.string().trim().min(1).nullable().optional(),
  }),
  /** `followed`: schedules that now carry the new harness (absent when the schedule sync failed). */
  output: z.object({ resolved: z.string(), followed: z.number().optional() }),
});

// --- the bot's Paseo schedules

const harness = z.object({ provider: z.string(), model: z.string().nullable(), modeId: z.string().nullable(), thinkingOptionId: z.string().nullable() });
export type ScheduleHarness = z.infer<typeof harness>;

/** One run of a schedule, as Paseo records it (its chat may be archived). */
const scheduleRun = z.object({
  agentId: z.string().nullable(),
  status: z.enum(["running", "succeeded", "failed"]),
  startedAt: z.string(),
});
export type ScheduleRun = z.infer<typeof scheduleRun>;
const scheduleRow = z.object({
  id: z.string(),
  name: z.string().nullable(),
  /** In words, e.g. "Daily at 08:00". */
  cadence: z.string(),
  status: z.enum(["active", "paused", "completed"]),
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  /** What runs, with defaults spelled out where the host lists them. */
  harness,
  /** The harness as stored in Paseo (null: unset, the default); the Custom editor starts from it. */
  stored: harness,
  /** Follows the main chat's harness; otherwise keeps its own. */
  follow: z.boolean(),
  /** Why a custom schedule is custom: differed when first seen, edited outside Homebot, or set in the panel. */
  note: z.enum(["adopted", "edited", "owner"]).nullable(),
  /** Not adopted yet, because the main harness cannot be resolved on this host. */
  pending: z.boolean(),
  /** Its latest runs, oldest first; only in lists made for the panel. */
  runs: z.array(scheduleRun).optional(),
});
export type ScheduleRow = z.infer<typeof scheduleRow>;
const scheduleList = z.object({
  rows: z.array(scheduleRow),
  mainError: z.string().nullable(),
  /** What a followed schedule runs: the main chat's provider, model and thinking with the provider's unattended mode. */
  target: harness.nullable(),
  /** False when the provider marks no unattended mode, so the target keeps the main chat's mode. */
  targetUnattended: z.boolean(),
  /** Runs recorded across all the bot's schedules, ended ones included (the panel's History count). */
  runCount: z.number().optional(),
});

/** Paseo schedules whose new chats start in the bot home; syncs followed ones with the main harness first. */
export const botSchedulesRpc = defineRpc({ name: "bot.schedules", input: botRef, output: scheduleList });

const historyRun = z.object({
  scheduleId: z.string(),
  agentId: z.string().nullable(),
  status: z.enum(["running", "succeeded", "failed"]),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  /** The first non-empty line of the run's output, or of its error when it failed. */
  summary: z.string().nullable(),
});
export type HistoryRun = z.infer<typeof historyRun>;

/** All runs of the bot's schedules, ended ones included, newest first; optionally of one schedule. */
export const botScheduleRunsRpc = defineRpc({
  name: "bot.schedule.runs",
  input: z.object({ botId: z.string(), scheduleId: z.string().nullable(), limit: z.number().int().min(1).max(500) }),
  output: z.object({
    runs: z.array(historyRun),
    total: z.number(),
    /** Every schedule with runs, for the filter (ended ones too). */
    schedules: z.array(z.object({ id: z.string(), name: z.string().nullable() })),
  }),
});

/** Follow the main chat (writes its harness into the schedule now) or keep the schedule's own harness. */
export const botScheduleFollowRpc = defineRpc({
  name: "bot.schedule.follow",
  input: z.object({ botId: z.string(), scheduleId: z.string(), follow: z.boolean() }),
  output: scheduleList,
});

/** A custom harness, checked on the host and written into the Paseo schedule; the schedule stops following. */
export const botScheduleHarnessRpc = defineRpc({
  name: "bot.schedule.harness",
  input: z.object({
    botId: z.string(),
    scheduleId: z.string(),
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1).nullable(),
    thinking: z.string().trim().min(1).nullable(),
    /** null: the schedule's mode within the same provider, else Claude's Auto or the provider's default. */
    modeId: z.string().trim().min(1).nullable(),
  }),
  output: scheduleList,
});

export const botScheduleActionRpc = defineRpc({
  name: "bot.schedule.action",
  input: z.object({ botId: z.string(), scheduleId: z.string(), action: z.enum(["pause", "resume", "run"]) }),
  output: scheduleList,
});

/** Channel side-chat settings from homebot.json (`archiveAfterHours`: positive hours, or null when off). */
export const botChannelsRpc = defineRpc({
  name: "bot.channels",
  input: botRef,
  output: z.object({ archiveAfterHours: z.number().positive().nullable() }),
});

export const botSetChannelsRpc = defineRpc({
  name: "bot.channels.set",
  input: z.object({ botId: z.string(), archiveAfterHours: z.number().positive().nullable() }),
  output: z.object({ archiveAfterHours: z.number().positive().nullable() }),
});

export const botAdoptRpc = defineRpc({
  name: "bot.adopt",
  input: z.object({ path: z.string().trim().min(1) }),
  output: created,
});

export const botNewMainRpc = defineRpc({
  name: "bot.new-main",
  input: z.object({ botId: z.string(), flush: z.boolean().optional(), force: z.boolean().optional() }),
  output: z.object({ accepted: z.literal(true) }),
});

/** ensureMain: the live main chat, created first when the bot has none. */
export const botOpenMainRpc = defineRpc({
  name: "bot.open-main",
  input: botRef,
  output: z.object({ agentId: z.string() }),
});

/** Copies each live bot's icon.svg on this host into its workspace (ICON_KEY); also labels bot workspaces "bot". */
export const botSyncRpc = defineRpc({
  name: "bot.sync",
  input: z.object({}),
  output: z.object({ ok: z.literal(true) }),
});

/**
 * The workspace metadata key holding the bot's checked icon.svg. Workspace snapshots reach the app from
 * every connected host, so the sidebar can draw any host's bots without asking that host.
 */
export const ICON_KEY = "homebotIcon";

export function botIconOf(metadata: unknown): string | null {
  const svg = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>)[ICON_KEY] : null;
  return typeof svg === "string" ? svg : null;
}

export const botRetireRpc = defineRpc({
  name: "bot.retire",
  input: botRef,
  output: z.object({ ok: z.boolean() }),
});

/** The bot fields stored on a workspace's `metadata.homebot`. */
export interface BotWorkspaceMeta {
  botId: string;
  home: string;
  mainAgentId?: string | null;
}

export type BotRole = "main" | "previous" | "side" | "scheduled" | "worker";

/** The bot fields stored on an agent's `metadata.homebot`. */
export interface BotAgentMeta {
  botId: string;
  home: string;
  role: BotRole;
}

/** Reads `metadata.homebot` when it has the bot shape; anything else is "not a bot". */
export function botMetaOf(metadata: unknown): (BotWorkspaceMeta & Partial<BotAgentMeta>) | null {
  if (!metadata || typeof metadata !== "object") return null;
  const hb = (metadata as Record<string, unknown>).homebot;
  if (!hb || typeof hb !== "object") return null;
  const { botId, home } = hb as Record<string, unknown>;
  if (typeof botId !== "string" || typeof home !== "string") return null;
  return hb as BotWorkspaceMeta & Partial<BotAgentMeta>;
}

// --- memory tidy-up

const tidyFileChange = z.object({
  path: z.string(),
  status: z.enum(["added", "updated", "removed"]),
});
export type TidyFileChange = z.infer<typeof tidyFileChange>;

const tidyDiffCounts = z.object({
  added: z.number(),
  merged: z.number(),
  updated: z.number(),
  minor: z.number(),
  removed: z.number(),
});
export type TidyDiffCounts = z.infer<typeof tidyDiffCounts>;

/** Structure review: fact lines that moved from one memory file to another. */
const tidyMove = z.object({ from: z.string(), to: z.string(), lines: z.number() });
export type TidyMove = z.infer<typeof tidyMove>;

/** Structure review: facts no longer found, new facts with no source, pointers to missing files, facts moved out of MEMORY.md. */
const tidyWarnings = z.object({
  lost: z.array(z.string()),
  unsourced: z.array(z.string()),
  dangling: z.array(z.string()),
  /** MEMORY.md facts now only in topic files. */
  demoted: z.array(z.string()).optional(),
});
export type TidyWarnings = z.infer<typeof tidyWarnings>;

/** A deterministic structure signal (a hint for the weekly review). */
const tidySignal = z.object({
  kind: z.enum(["catch-all", "large", "tiny", "orphan", "dangling", "duplicate"]),
  path: z.string(),
  detail: z.string(),
});
export type TidySignal = z.infer<typeof tidySignal>;

/** Compact summary of the latest substantive tidy-up (carried by the polled status RPC, no line bodies). */
const tidySummary = z.object({
  at: z.number(),
  tookMs: z.number(),
  chats: z.number(),
  changeId: z.string(),
  note: z.string().optional(),
  files: z.array(tidyFileChange),
  counts: tidyDiffCounts,
  /** Lines moved to memory/archive.md. */
  moved: z.number(),
  /** Lines in use again, given today's date and moved up. */
  refreshed: z.number(),
  /** Secret-looking new lines left out. */
  dropped: z.number(),
  moves: z.array(tidyMove).optional(),
  warnings: tidyWarnings.optional(),
});
export type TidySummary = z.infer<typeof tidySummary>;

const every = z.enum(["night", "week"]);

const lastRun = z.object({ at: z.number(), by: z.enum(["night", "now"]), chats: z.number(), changed: z.boolean(), error: z.string().nullable() }).nullable();

const tidyStatus = z.object({
  on: z.boolean(),
  every,
  /** A tidy-up or structure review is running for this bot. */
  running: z.boolean(),
  runningKind: z.enum(["tidy-up", "restructure"]).nullable(),
  /** The failure that turned it off after too many in a row; null when on or turned off by the owner. */
  turnedOff: z.string().nullable(),
  /** Header of the last tidy-up that changed something (no diff lines). */
  last: tidySummary.nullable(),
  /** The last tidy-up that ended, changed or not. */
  lastRun,
  /** Number of stored change records available in History. */
  changeCount: z.number(),
  /** The weekly structure review (Sundays from 5 AM). */
  structure: z.object({
    on: z.boolean(),
    /** The last review that changed something. */
    last: tidySummary.nullable(),
    /** The last review that ended, changed or not. */
    lastRun,
    /** Current signals in memory/ (hints for the next review). */
    signals: z.array(tidySignal),
  }),
});
export type TidyStatus = z.infer<typeof tidyStatus>;

const tidyHistoryRow = z.object({
  id: z.string(),
  at: z.number(),
  by: z.enum(["tidy-up", "restore", "restructure"]),
  of: z.string().optional(),
  note: z.string().optional(),
  files: z.array(tidyFileChange),
  counts: tidyDiffCounts,
  added: z.array(z.string()),
  removed: z.array(z.string()),
  /** Whether a full `before/` snapshot is on disk and can be restored. */
  restorable: z.boolean(),
  /** Live memory/ already matches the snapshot restored by this row. */
  atSnapshot: z.boolean().optional(),
  /** Restoring this snapshot will replace newer tidy-ups or edits made since this row. */
  overwritesNewer: z.boolean().optional(),
  moves: z.array(tidyMove).optional(),
  warnings: tidyWarnings.optional(),
});
export type TidyHistoryRow = z.infer<typeof tidyHistoryRow>;

export const tidyStatusRpc = defineRpc({ name: "bot.tidy.status", input: botRef, output: tidyStatus });

/** On-demand change history with MEMORY.md diffs computed from `.homebot/changes/<id>/` (never polled). */
export const tidyHistoryRpc = defineRpc({
  name: "bot.tidy.history",
  input: botRef,
  output: z.object({ rows: z.array(tidyHistoryRow) }),
});

/** Starts a tidy-up now, even with no new chats; refused while one runs or a chat of the bot is working. */
export const tidyNowRpc = defineRpc({ name: "bot.tidy.now", input: botRef, output: z.object({ accepted: z.literal(true) }) });

/** Starts a structure review now; refused while a tidy-up or review runs or a chat of the bot is working. */
export const tidyRestructureRpc = defineRpc({ name: "bot.tidy.restructure", input: botRef, output: z.object({ accepted: z.literal(true) }) });

/** Restores `<home>/memory/` to the pre-change snapshot of `rowId` (preserving and appending to `memory/tidy-log.md`). */
export const tidyUndoRpc = defineRpc({
  name: "bot.tidy.undo",
  input: z.object({ botId: z.string(), rowId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});

export const tidySetRpc = defineRpc({
  name: "bot.tidy.set",
  input: z.object({ botId: z.string(), on: z.boolean().optional(), every: every.optional(), restructure: z.boolean().optional() }),
  output: z.object({ ok: z.literal(true) }),
});

// --- post-archive orphan subagent cleanup

/**
 * Durable lineage key stored on child agents spawned by a bot chat. Survives Paseo's cross-workspace
 * detach (which strips `paseo.parent-agent-id` when the parent is archived) and daemon restarts.
 */
export const HOMEBOT_PARENT_KEY = "homebotParent";

export interface BotParentMeta {
  parentAgentId: string;
  botId: string;
}

export function botParentMetaOf(metadata: unknown): BotParentMeta | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = (metadata as Record<string, unknown>)[HOMEBOT_PARENT_KEY];
  if (!raw || typeof raw !== "object") return null;
  const { parentAgentId, botId } = raw as Record<string, unknown>;
  if (typeof parentAgentId !== "string" || typeof botId !== "string") return null;
  return { parentAgentId, botId };
}

const orphanSubagent = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(["initializing", "idle", "running", "error", "closed"]),
  workspaceId: z.string().nullable(),
  workspaceName: z.string().nullable(),
  cwd: z.string(),
  humanTouched: z.boolean(),
  running: z.boolean(),
});
export type OrphanSubagent = z.infer<typeof orphanSubagent>;

const orphanCleanupPrompt = z.object({
  id: z.string(),
  archivedAgentId: z.string(),
  archivedAgentTitle: z.string(),
  archivedAgentRole: z.enum(["main", "previous", "side", "scheduled", "worker"]),
  botId: z.string(),
  botName: z.string(),
  createdAt: z.number(),
  lastError: z.string().nullable().optional(),
  subagents: z.array(orphanSubagent),
});
export type OrphanCleanupPrompt = z.infer<typeof orphanCleanupPrompt>;

/** Streams the host's pending post-archive orphan-subagent cleanup prompts; keeps all clients in sync. */
export const orphanPromptsSub = defineSubscription({
  name: "bot.orphans.watch",
  input: z.object({}),
  event: z.object({ prompts: z.array(orphanCleanupPrompt) }),
});

/** Restores the archived bot chat by sending it a cleanup prompt covering its leftover subagents and worktrees. */
export const orphanRestoreRpc = defineRpc({
  name: "bot.orphans.restore",
  input: z.object({ promptId: z.string() }),
  output: z.object({ ok: z.literal(true), agentId: z.string() }),
});

/** Dismisses a pending cleanup prompt across all connected clients without touching the subagents. */
export const orphanDismissRpc = defineRpc({
  name: "bot.orphans.dismiss",
  input: z.object({ promptId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});

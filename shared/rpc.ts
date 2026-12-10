import { defineRpc } from "@getpaseo/plugin";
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

/** The main chat's harness from homebot.json, and what Paseo resolves it to (or why it cannot). */
export const botMainRpc = defineRpc({
  name: "bot.main",
  input: botRef,
  output: z.object({
    provider: z.string(),
    model: z.string().nullable(),
    thinking: z.string().nullable(),
    resolved: z.string().nullable(),
    resolvedThinking: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

/** Writes homebot.json's main after checking it; the next main chat (and workers, Slack chats, tidy-ups) use it. */
export const botSetMainRpc = defineRpc({
  name: "bot.main.set",
  input: z.object({
    botId: z.string(),
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1).nullable(),
    thinking: z.string().trim().min(1).nullable().optional(),
  }),
  output: z.object({ resolved: z.string() }),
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

const tidySummary = z.object({
  at: z.number(),
  tookMs: z.number(),
  chats: z.number(),
  rowId: z.string().nullable(),
  /** Concise summary from the AutoDream consolidation run. */
  note: z.string().optional(),
  /** Topic and archive files added, rewritten, or removed under memory/. */
  files: z.array(tidyFileChange).optional(),
  /** New facts, as their text. */
  learned: z.array(z.string()),
  /** Old facts a newer one replaced. */
  replaced: z.array(z.string()),
  filed: z.array(z.object({ topic: z.string(), count: z.number() })),
  /** Lines moved to memory/archive.md. */
  moved: z.number(),
  /** Repeated lines merged into one. */
  merged: z.number(),
  /** Lines in use again, given today's date and moved up (absent in runs before it existed). */
  refreshed: z.number().optional(),
  /** Secret-looking new lines left out. */
  dropped: z.number(),
});
export type TidySummary = z.infer<typeof tidySummary>;

const every = z.enum(["night", "week"]);

const tidyStatus = z.object({
  on: z.boolean(),
  every,
  running: z.boolean(),
  /** The failure that turned it off after too many in a row; null when on or turned off by the owner. */
  turnedOff: z.string().nullable(),
  /** The last tidy-up that changed something. */
  last: tidySummary.nullable(),
  /** The last tidy-up that ended, changed or not. */
  lastRun: z
    .object({ at: z.number(), by: z.enum(["night", "now"]), chats: z.number(), changed: z.boolean(), error: z.string().nullable() })
    .nullable(),
  /** Changes to memory/, newest first. */
  history: z.array(
    z.object({
      id: z.string(),
      at: z.number(),
      by: z.enum(["tidy-up", "undo"]),
      added: z.array(z.string()),
      removed: z.array(z.string()),
      undone: z.boolean(),
      note: z.string().optional(),
      files: z.array(tidyFileChange).optional(),
      /** Full-directory snapshot exists on disk and can be restored. */
      snapshot: z.boolean().optional(),
      /** Row originally saved a snapshot that has since been pruned from disk. */
      snapshotExpired: z.boolean().optional(),
      /** Live memory/ already matches the snapshot restored by this row. */
      atSnapshot: z.boolean().optional(),
      /** Restoring this snapshot will replace newer tidy-ups or edits made since this row. */
      overwritesNewer: z.boolean().optional(),
    }),
  ),
});
export type TidyStatus = z.infer<typeof tidyStatus>;

export const tidyStatusRpc = defineRpc({ name: "bot.tidy.status", input: botRef, output: tidyStatus });

/** Starts a tidy-up now, even with no new chats; refused while one runs or a chat of the bot is working. */
export const tidyNowRpc = defineRpc({ name: "bot.tidy.now", input: botRef, output: z.object({ accepted: z.literal(true) }) });

/** Takes back one change to MEMORY.md (Orca's Undo); lines edited since stay as they are. */
export const tidyUndoRpc = defineRpc({
  name: "bot.tidy.undo",
  input: z.object({ botId: z.string(), rowId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});

export const tidySetRpc = defineRpc({
  name: "bot.tidy.set",
  input: z.object({ botId: z.string(), on: z.boolean().optional(), every: every.optional() }),
  output: z.object({ ok: z.literal(true) }),
});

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
  }),
  output: created,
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

const tidySummary = z.object({
  at: z.number(),
  tookMs: z.number(),
  chats: z.number(),
  rowId: z.string().nullable(),
  /** New facts, as their text. */
  learned: z.array(z.string()),
  /** Old facts a newer one replaced. */
  replaced: z.array(z.string()),
  filed: z.array(z.object({ topic: z.string(), count: z.number() })),
  /** Lines moved to memory/archive.md. */
  moved: z.number(),
  /** Secret-looking new lines left out. */
  dropped: z.number(),
});
export type TidySummary = z.infer<typeof tidySummary>;

const tidyStatus = z.object({
  on: z.boolean(),
  running: z.boolean(),
  /** The last tidy-up that changed something. */
  last: tidySummary.nullable(),
  /** The last tidy-up that ended, changed or not. */
  lastRun: z
    .object({ at: z.number(), by: z.enum(["night", "now"]), chats: z.number(), changed: z.boolean(), error: z.string().nullable() })
    .nullable(),
  /** Changes to MEMORY.md, newest first. */
  history: z.array(z.object({ id: z.string(), at: z.number(), added: z.array(z.string()), removed: z.array(z.string()), undone: z.boolean() })),
});
export type TidyStatus = z.infer<typeof tidyStatus>;

export const tidyStatusRpc = defineRpc({ name: "bot.tidy.status", input: botRef, output: tidyStatus });

/** Starts a tidy-up now, even with no new chats; refused while one runs or a chat of the bot is working. */
export const tidyNowRpc = defineRpc({ name: "bot.tidy.now", input: botRef, output: z.object({ accepted: z.literal(true) }) });

/** Takes back one tidy-up's change to MEMORY.md; lines edited since stay as they are. */
export const tidyUndoRpc = defineRpc({
  name: "bot.tidy.undo",
  input: z.object({ botId: z.string(), rowId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});

export const tidySetRpc = defineRpc({
  name: "bot.tidy.set",
  input: z.object({ botId: z.string(), on: z.boolean() }),
  output: z.object({ ok: z.literal(true) }),
});

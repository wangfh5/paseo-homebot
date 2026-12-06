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

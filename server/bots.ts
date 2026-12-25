import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginHandlerContext, PluginNotifications } from "@getpaseo/plugin/server";
import { findSvgIconProblem, PLUGIN_SVG_ICON_MAX_BYTES } from "@getpaseo/plugin";
import { existsSync, mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import type { IconGlyph } from "../shared/icon";
import { type BotWorkspaceMeta, botIconOf, botMetaOf, ICON_KEY } from "../shared/rpc";
import {
  type HomebotJson,
  MARKER,
  assertPlaceable,
  botLabel,
  canonical,
  channelArchiveHours,
  defaultParent,
  newBotId,
  mainProvider,
  newMarker,
  readLocalSettings,
  readMarker,
  readRegular,
  slugify,
  seedHome,
  writeMarker,
} from "./home";

type PaseoApi = PluginHandlerContext["paseo"];
type Workspace = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];

/** The Paseo workspace label on every bot workspace; the owner hides bots from the list with Paseo's label filter. */
const BOT_LABEL = "bot";
export const FLUSH_PROMPT = "Before this chat is retired, save anything durable to memory. Then reply NO_REPLY.";

let notifications: PluginNotifications | null = null;

export function setNotifications(n: PluginNotifications) {
  notifications = n;
}
function botTitle(home: string) {
  const marker = readMarker(home);
  return marker ? botLabel(marker) : "Bot";
}

function notify(input: Parameters<PluginNotifications["send"]>[0]) {
  notifications?.send(input).catch((error) => console.error("[homebot] notify failed:", String(error)));
}

// --- per-bot async mutex: ensureMain, newMain and archive bookkeeping serialise per bot.
const locks = new Map<string, Promise<unknown>>();
export function withLock<T>(botId: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(botId) ?? Promise.resolve()).then(fn);
  locks.set(
    botId,
    run.catch(() => {}),
  );
  return run;
}

const rotating = new Map<string, Promise<void>>();

// --- lookup
const dirOf = (w: Workspace) => w.workspaceDirectory ?? w.projectRootPath;

export async function listWorkspaces(paseo: PaseoApi): Promise<Workspace[]> {
  const all: Workspace[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const res = await paseo.workspaces.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    all.push(...res.entries);
    cursor = res.pageInfo.nextCursor ?? undefined;
    if (!cursor) break;
  }
  return all.filter((w) => !w.archivingAt);
}

export async function findBot(paseo: PaseoApi, botId: string) {
  const ws = (await listWorkspaces(paseo)).find((w) => botMetaOf(w.metadata)?.botId === botId);
  if (!ws) throw new Error(`No live bot ${botId} on this host`);
  return { ws, meta: botMetaOf(ws.metadata)! as BotWorkspaceMeta };
}

async function isLive(paseo: PaseoApi, agentId: string) {
  try {
    const res = await paseo.agents.ref(agentId).refresh();
    return !!res && !res.agent.archivedAt;
  } catch {
    return false;
  }
}

function mustMarker(home: string): HomebotJson {
  const marker = readMarker(home);
  if (!marker) throw new Error(`${home}/${MARKER} is missing or invalid`);
  return marker;
}

const mmdd = () => {
  const d = new Date();
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

async function setBotMeta(paseo: PaseoApi, workspaceId: string, meta: BotWorkspaceMeta) {
  await paseo.workspaces.ref(workspaceId).setMetadata({ homebot: meta as unknown as JsonValue });
}

/** What a new main chat (and a worker or channel chat, which follow it) is created with. */
export interface MainConfig {
  /** `provider/model`, as the SDK and Paseo's create_agent tool require. */
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
}

const resolvedMains = new Map<string, { key: string; config: MainConfig }>();

/**
 * `homebot.json`'s `main` checked against what Paseo lists on this host (before a rotation archives anything):
 * a set `model` must be listed for the provider, unset means its default; a set `modeId` must be one of its
 * modes, and is dropped for a provider without modes (a pi bot keeps working with a leftover `auto`); a set
 * `thinkingOptionId` must be one of the model's thinking options, and is dropped for a model without any.
 */
export async function mainConfig(paseo: PaseoApi, marker: HomebotJson): Promise<MainConfig> {
  const config = await checkHarness(paseo, marker.main);
  resolvedMains.set(marker.id, { key: JSON.stringify(marker.main), config });
  return config;
}

/** `mainConfig`'s check for any `main`-shaped harness (a schedule's too), without remembering it as the bot's main. */
export async function checkHarness(paseo: PaseoApi, main: HomebotJson["main"]): Promise<MainConfig> {
  const id = main.provider || "claude";
  const want = main.model;
  const { models } = await paseo.providers.listModels(id);
  const pick = want ? models?.find((m) => m.id === want) : (models?.find((m) => m.isDefault) ?? models?.[0]);
  if (!pick) throw new Error(want ? `main.model ${JSON.stringify(want)} is not a ${id} model on this host` : `No ${id} model available on this host`);
  let modeId = main.modeId ?? (id === "claude" ? "auto" : undefined);
  if (modeId) {
    const { modes } = await paseo.providers.listModes(id);
    if (!modes?.length) modeId = undefined;
    else if (!modes.some((m) => m.id === modeId)) {
      throw new Error(`main.modeId ${JSON.stringify(modeId)} is not a ${id} mode on this host (${modes.map((m) => m.id).join(", ")})`);
    }
  }
  let thinkingOptionId = main.thinkingOptionId;
  const levels = pick.thinkingOptions ?? [];
  if (thinkingOptionId && !levels.length) thinkingOptionId = undefined;
  else if (thinkingOptionId && !levels.some((t) => t.id === thinkingOptionId)) {
    throw new Error(`main.thinkingOptionId ${JSON.stringify(thinkingOptionId)} is not a thinking option of ${id}/${pick.id} (${levels.map((t) => t.id).join(", ")})`);
  }
  return { provider: `${id}/${pick.id}`, ...(modeId ? { modeId } : {}), ...(thinkingOptionId ? { thinkingOptionId } : {}) };
}

/** The last `mainConfig` for this marker, if `main` has not changed since; for hooks, which must not wait on Paseo. */
export function knownMainConfig(marker: HomebotJson): MainConfig | null {
  const known = resolvedMains.get(marker.id);
  return known && known.key === JSON.stringify(marker.main) ? known.config : null;
}

async function createMain(paseo: PaseoApi, workspaceId: string, meta: BotWorkspaceMeta) {
  const marker = mustMarker(meta.home);
  const agent = await paseo.workspaces.ref(workspaceId).agents.create({
    config: await mainConfig(paseo, marker),
    title: `${botLabel(marker)} · ${mmdd()}`,
    metadata: { homebot: { botId: meta.botId, home: meta.home, role: "main" } },
  });
  await setBotMeta(paseo, workspaceId, { ...meta, mainAgentId: agent.id });
  return agent.id;
}

// --- ensureMain: the one path that creates a main chat.
async function ensureMainLocked(paseo: PaseoApi, botId: string) {
  const { ws, meta } = await findBot(paseo, botId);
  if (meta.mainAgentId && (await isLive(paseo, meta.mainAgentId))) return meta.mainAgentId;
  return createMain(paseo, ws.id, meta);
}

export function ensureMain(paseo: PaseoApi, botId: string) {
  return withLock(botId, () => ensureMainLocked(paseo, botId));
}

async function rotate(paseo: PaseoApi, botId: string, flush: boolean, force: boolean) {
  const { ws, meta } = await findBot(paseo, botId);
  // Before the flush, so a bad marker or model never retires a main; only the worker check below can
  // still keep a main that was told it is retiring.
  await mainConfig(paseo, mustMarker(meta.home));
  const oldId = meta.mainAgentId && (await isLive(paseo, meta.mainAgentId)) ? meta.mainAgentId : null;
  if (flush && oldId) {
    try {
      await paseo.agents.ref(oldId).run(FLUSH_PROMPT, { activeTurnBehavior: "queue", timeoutMs: 60_000 });
    } catch (error) {
      console.log("[homebot] flush ignored:", String(error));
    }
  }
  // The flush turn may have started a worker; archiving the main would archive it too.
  if (oldId && !force) await refuseLiveWorkers(paseo, oldId);
  const newId = await createMain(paseo, ws.id, meta);
  if (oldId) {
    const old = paseo.agents.ref(oldId);
    await old.setMetadata({ homebot: { botId, home: meta.home, role: "previous" } });
    await old.archive();
  }
  notify({
    title: botTitle(meta.home),
    body: "New main chat ready",
    open: { type: "agent", agentId: newId },
  });
}

/**
 * Archiving a main archives its workers in the same workspace, running or not, and their completion
 * notices to the archived main are dropped. So rotation waits until no worker is running, starting,
 * idle with background work (a backgrounded command) that will wake it again, or changed in the last
 * 10 s: Paseo delivers `agent_finished` to the main about 2 s after a worker goes idle.
 */
async function refuseLiveWorkers(paseo: PaseoApi, mainId: string) {
  const { entries } = await paseo.agents.list({ filter: { labels: { "paseo.parent-agent-id": mainId } } });
  const live = entries.filter(
    ({ agent }) =>
      agent.status === "running" ||
      agent.status === "initializing" ||
      (agent.backgroundWork?.count ?? 0) > 0 ||
      Date.now() - Date.parse(agent.updatedAt) < 10_000,
  );
  if (!live.length) return;
  const names = live.map(({ agent }) => `"${agent.title ?? "untitled"}" (${agent.id.slice(0, 8)})`).join(", ");
  throw new Error(`The main chat still has live or just-finished workers: ${names}. Wait for them to finish, or use /newmain force.`);
}

/**
 * Refuses while the main has live workers (unless `force`); otherwise returns at once and rotates in
 * the background. A second request while one is pending joins it, so concurrent calls rotate once.
 */
export async function newMain(paseo: PaseoApi, botId: string, flush = false, force = false) {
  const { meta } = await findBot(paseo, botId);
  if (!rotating.has(botId) && meta.mainAgentId && !force) await refuseLiveWorkers(paseo, meta.mainAgentId);
  // Checked again after the awaits, with no await before `rotating.set`, so concurrent calls join.
  if (!rotating.has(botId)) {
    const job = withLock(botId, () => rotate(paseo, botId, flush, force))
      .catch((error) => {
        console.error("[homebot] newMain failed:", String(error));
        // No `key`: Paseo drops a repeated key for 60 s, which would hide a second failure.
        notify({ title: "Bot", body: `New main chat failed: ${String(error)}`.slice(0, 200) });
      })
      .finally(() => rotating.delete(botId));
    rotating.set(botId, job);
  }
  return { accepted: true as const };
}

/** `agent.archive.after` for a main: clear the workspace pointer so the next ensureMain recreates them. */
export function clearMainIfArchived(paseo: PaseoApi, botId: string, workspaceId: string, agentId: string) {
  return withLock(botId, async () => {
    const ws = await paseo.workspaces.ref(workspaceId).refresh();
    const meta = ws && botMetaOf(ws.metadata);
    if (!meta || meta.mainAgentId !== agentId) return;
    await setBotMeta(paseo, workspaceId, { ...meta, mainAgentId: null });
  });
}

// --- create / adopt / retire
async function register(paseo: PaseoApi, home: string, marker: HomebotJson) {
  const workspaces = await listWorkspaces(paseo);
  // A copied folder whose id is already live elsewhere on this host gets a new id.
  if (workspaces.some((w) => botMetaOf(w.metadata)?.botId === marker.id && botMetaOf(w.metadata)?.home !== home)) {
    marker = { ...marker, id: newBotId() };
    writeMarker(home, marker);
  }
  const botId = marker.id;
  const title = marker.name;
  const existing = workspaces.find((w) => canonical(dirOf(w)) === home);
  const workspaceId = existing
    ? existing.id
    : (await paseo.workspaces.create({ source: { kind: "directory", path: home }, title, metadata: { homebot: { botId, home } } })).id;
  try {
    if (existing) {
      const prior = botMetaOf(existing.metadata);
      await setBotMeta(paseo, workspaceId, { ...(prior?.botId === botId ? prior : {}), botId, home });
      await paseo.workspaces.ref(workspaceId).setTitle(title);
    }
    await paseo.workspaces.ref(workspaceId).setLabel(BOT_LABEL, { assigned: true });
    return { botId, workspaceId, mainAgentId: await ensureMain(paseo, botId) };
  } catch (error) {
    // A workspace this call created goes too, so a failed create or adopt leaves no bot behind.
    if (!existing) await paseo.workspaces.archive(workspaceId).catch(() => {});
    throw error;
  }
}

/** Seeds the home, then registers it; a failure takes back what the seeding wrote. */
async function seedAndRegister(
  paseo: PaseoApi,
  home: string,
  marker: HomebotJson,
  writeNew: boolean,
  local: Record<string, unknown>,
  icon?: { glyph?: IconGlyph; color?: number },
) {
  const undo = seedHome(home, marker, writeNew, local, icon);
  try {
    return await register(paseo, home, marker);
  } catch (error) {
    undo();
    throw error;
  }
}

/** `main` for a chosen harness: Claude keeps Auto mode; another provider gets its own default mode. */
export function mainFor(provider: string, model?: string | null, keepMode?: string, thinking?: string | null): HomebotJson["main"] {
  const modeId = keepMode ?? (provider === "claude" ? "auto" : undefined);
  return { provider, ...(model ? { model } : {}), ...(modeId ? { modeId } : {}), ...(thinking ? { thinkingOptionId: thinking } : {}) };
}

export async function listProviders(paseo: PaseoApi) {
  const { entries } = await paseo.providers.snapshot();
  return entries.filter((e) => e.enabled !== false && (e.status === "ready" || e.status === "loading")).map((e) => ({ id: e.provider, label: e.label ?? e.provider }));
}

/** Paseo's label, or the raw id capitalised when Paseo gives none or just repeats the id ("medium" → "Medium"). */
export const labelOf = (label: string | undefined | null, id: string) => (label && label !== id ? label : id.charAt(0).toUpperCase() + id.slice(1));

export async function listProviderModels(paseo: PaseoApi, provider: string) {
  const { models, error } = await paseo.providers.listModels(provider);
  if (!models?.length) throw new Error(error || `No ${provider} model on this host`);
  return models.map((m) => ({
    id: m.id,
    label: labelOf(m.label, m.id),
    isDefault: !!m.isDefault,
    legacy: !!m.legacy,
    thinking: (m.thinkingOptions ?? []).map((t) => ({ id: t.id, label: labelOf(t.label, t.id) })),
    defaultThinking: m.defaultThinkingOptionId ?? m.thinkingOptions?.find((t) => t.isDefault)?.id ?? null,
  }));
}

/**
 * A provider's modes; `unattended` is Paseo's `isUnattended` flag (listed from Paseo 0.21 on, so false on older hosts),
 * `isDefault` the provider's default mode from Paseo's provider snapshot.
 */
export async function listProviderModes(paseo: PaseoApi, provider: string) {
  const [{ modes }, { entries }] = await Promise.all([paseo.providers.listModes(provider), paseo.providers.snapshot()]);
  const defaultId = entries.find((e) => e.provider === provider)?.defaultModeId ?? null;
  return (modes ?? []).map((m) => ({
    id: m.id,
    label: labelOf(m.label, m.id),
    unattended: (m as { isUnattended?: boolean }).isUnattended === true,
    isDefault: m.id === defaultId,
  }));
}

/**
 * This host's agent profiles whose provider is available, each with Paseo's labels joined into a summary. Only
 * provider, model, mode and thinking are used: a profile's options and system prompt do not apply to a bot.
 */
export async function listProfiles(paseo: PaseoApi) {
  const [{ config }, providers] = await Promise.all([paseo.config.get(), listProviders(paseo)]);
  const profiles = (config.agentProfiles ?? []).filter((p) => providers.some((x) => x.id === p.provider));
  const ids = [...new Set(profiles.map((p) => p.provider))];
  // Labels are cosmetic: a provider whose models or modes fail to list falls back to ids.
  const [models, modes] = await Promise.all([
    Promise.all(ids.map((id) => listProviderModels(paseo, id).catch(() => []))),
    Promise.all(ids.map((id) => listProviderModes(paseo, id).catch(() => []))),
  ]);
  return profiles.map((p) => {
    const i = ids.indexOf(p.provider);
    const model = p.model ? models[i].find((m) => m.id === p.model) : undefined;
    const summary = [
      providers.find((x) => x.id === p.provider)?.label ?? p.provider,
      p.model ? (model?.label ?? labelOf(null, p.model)) : null,
      p.modeId ? (modes[i].find((m) => m.id === p.modeId)?.label ?? labelOf(null, p.modeId)) : null,
      p.thinkingOptionId ? (model?.thinking.find((t) => t.id === p.thinkingOptionId)?.label ?? labelOf(null, p.thinkingOptionId)) : null,
    ];
    return {
      id: p.id,
      name: p.name,
      icon: p.icon ?? null,
      color: p.color ?? null,
      provider: p.provider,
      model: p.model ?? null,
      thinking: p.thinkingOptionId ?? null,
      modeId: p.modeId ?? null,
      summary: summary.filter(Boolean).join(" · "),
    };
  });
}

export async function botMain(paseo: PaseoApi, botId: string) {
  const marker = mustMarker((await findBot(paseo, botId)).meta.home);
  const provider = mainProvider(marker);
  const modeId = mainFor(provider, null, marker.main.modeId).modeId ?? null;
  const base = { provider, model: marker.main.model ?? null, thinking: marker.main.thinkingOptionId ?? null, modeId };
  try {
    const config = await mainConfig(paseo, marker);
    return { ...base, resolved: config.provider, resolvedThinking: config.thinkingOptionId ?? null, resolvedMode: config.modeId ?? null, error: null };
  } catch (error) {
    return { ...base, resolved: null, resolvedThinking: null, resolvedMode: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Checked before it is written, so a bad choice leaves homebot.json as it was. `modeId` omitted keeps the mode only
 * within the same provider; null is the provider's default (Claude's `auto`).
 */
export async function setBotMain(paseo: PaseoApi, botId: string, provider: string, model: string | null, thinking: string | null = null, modeId?: string | null) {
  const { meta } = await findBot(paseo, botId);
  const marker = mustMarker(meta.home);
  const keep = modeId !== undefined ? (modeId ?? undefined) : mainProvider(marker) === provider ? marker.main.modeId : undefined;
  const next = { ...marker, main: mainFor(provider, model, keep, thinking) };
  const { provider: resolved } = await mainConfig(paseo, next);
  // Read again: a schedule sync may have written homebot.json while Paseo was checking.
  writeMarker(meta.home, { ...(readMarker(meta.home) ?? marker), main: next.main });
  return { resolved };
}

export async function botChannels(paseo: PaseoApi, botId: string) {
  const marker = mustMarker((await findBot(paseo, botId)).meta.home);
  return { archiveAfterHours: channelArchiveHours(marker) };
}

export async function setBotChannels(paseo: PaseoApi, botId: string, archiveAfterHours: number | null) {
  const { meta } = await findBot(paseo, botId);
  const marker = mustMarker(meta.home);
  const next: HomebotJson = { ...marker, channels: { ...(marker.channels ?? {}), archiveAfterHours } };
  writeMarker(meta.home, next);
  return { archiveAfterHours: channelArchiveHours(next) };
}

export async function createBot(
  paseo: PaseoApi,
  input: { name: string; parent?: string; glyph?: IconGlyph; color?: number; provider?: string; model?: string; thinking?: string },
) {
  const parent = canonical(input.parent || defaultParent());
  const path = join(parent, slugify(input.name));
  assertPlaceable(path);
  // The usual failure (no model for the provider) is caught before anything is written.
  const marker = newMarker(input.name, mainFor(input.provider ?? "claude", input.model, undefined, input.thinking));
  await mainConfig(paseo, marker);
  // APFS is case-insensitive: "Documents" under ~ is ~/Documents. Never seed templates into a folder in use.
  const fresh = !existsSync(path);
  if (!fresh && readdirSync(path).some((f) => f !== ".DS_Store")) throw new Error(`${path} already exists and is not empty; adopt it instead`);
  mkdirSync(path, { recursive: true });
  const home = canonical(path);
  try {
    assertPlaceable(home);
    return await seedAndRegister(paseo, home, marker, true, {}, input);
  } catch (error) {
    if (fresh) {
      try {
        rmdirSync(path);
      } catch {}
    }
    throw error;
  }
}

export async function adoptBot(paseo: PaseoApi, input: { path: string }) {
  const home = canonical(input.path);
  assertPlaceable(home);
  if (!existsSync(home)) throw new Error(`${home} does not exist`);
  // Checked before anything is written, so a refusal leaves the folder untouched.
  const local = readLocalSettings(home);
  const marker = readMarker(home);
  if (!marker && existsSync(join(home, MARKER))) throw new Error(`${home}/${MARKER} is not a valid homebot marker`);
  const bot = marker ?? newMarker(home.split("/").pop() || "Bot");
  await mainConfig(paseo, bot);
  return seedAndRegister(paseo, home, bot, !marker, local);
}

/**
 * The sidebar draws every icon inline in one web page, where ids are global: two icons that both define
 * `id="g"` (the first seeded icons did, and drawn ones often do) would share one gradient. Prefix them per bot.
 * Also drop an XML prolog, comments or DOCTYPE before `<svg` (editor exports, drawn icons), which the check refuses.
 */
function scopeIds(svg: string, prefix: string) {
  return svg
    .replace(/^\uFEFF?\s*(?:(?:<\?xml[^>]*\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)\s*)*/i, "")
    .replace(/(\s)id=(["'])([^"']+)\2/g, `$1id=$2${prefix}-$3$2`)
    .replace(/url\(\s*(["']?)#([^)"'\s]+)\1\s*\)/g, `url($1#${prefix}-$2$1)`)
    .replace(/href=(["'])#([^"']+)\1/g, `href=$1#${prefix}-$2$1`);
}

/** Workspaces this daemon run has already checked for the `bot` label. */
const labelChecked = new Set<string>();
let lastSync = 0;

/**
 * Copies each live bot's icon.svg (a regular file within Paseo's inline-icon limit that passes its SVG
 * check, else null) into its workspace metadata, writing only changes. It also gives bot workspaces from
 * before the "bot" label that label, once per daemon run. `minGapMs` skips a call that comes too soon.
 */
export async function syncBots(paseo: PaseoApi, minGapMs = 0) {
  if (Date.now() - lastSync < minGapMs) return;
  lastSync = Date.now();
  for (const w of await listWorkspaces(paseo)) {
    const meta = botMetaOf(w.metadata);
    if (!meta) continue;
    // Resolved here so the rules hook can name the worker's provider/model without asking Paseo.
    const marker = readMarker(meta.home);
    if (marker && !knownMainConfig(marker)) await mainConfig(paseo, marker).catch((error) => console.error("[homebot] main config:", String(error)));
    const text = readRegular(join(meta.home, "icon.svg"), PLUGIN_SVG_ICON_MAX_BYTES);
    const scoped = text === null ? null : scopeIds(text, meta.botId);
    const svg = scoped !== null && !findSvgIconProblem(scoped) ? scoped : null;
    const ref = paseo.workspaces.ref(w.id);
    if (botIconOf(w.metadata) !== svg) {
      // null removes the key.
      await ref.setMetadata({ [ICON_KEY]: svg }).catch((error) => console.error("[homebot] icon failed:", String(error)));
    }
    if (labelChecked.has(w.id)) continue;
    labelChecked.add(w.id);
    // Paseo matches label names case-insensitively.
    if (!w.labels?.some((l) => l.trim().toLowerCase() === BOT_LABEL)) {
      await ref.setLabel(BOT_LABEL, { assigned: true }).catch((error) => console.error("[homebot] label failed:", String(error)));
    }
  }
}

export async function retireBot(paseo: PaseoApi, botId: string) {
  const { ws } = await findBot(paseo, botId);
  await paseo.workspaces.archive(ws.id);
  return { ok: true };
}

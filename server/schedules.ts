// A bot's Paseo schedules (new-agent schedules whose working folder is the bot home) either follow the main chat's
// harness or keep their own. Following ones get the main harness written into the stored schedule, so Paseo's own
// schedule page shows what will run. A followed schedule edited elsewhere turns custom and is never overwritten:
// `.homebot/schedules.json` keeps, per schedule, the harness Homebot last saw or wrote. The owner's choice lives in
// homebot.json as `customSchedules`, the ids that keep their own harness.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkHarness, findBot, listWorkspaces, mainFor } from "./bots";
import { type PaseoApi, connectDaemon, currentHandle } from "./handle";
import { type HomebotJson, canonical, readMarker, writeMarker } from "./home";
import { type ScheduleRow, type ScheduleRun, botMetaOf } from "../shared/rpc";

/** Provider, model, mode and thinking level of a new chat; null is "unset" (the provider's or model's default). */
export interface Harness {
  provider: string;
  model: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
}

export type Cadence = { type: "every"; everyMs: number } | { type: "cron"; expression: string; timezone?: string };

/** The fields of Paseo's schedule summary this module reads. */
export interface Schedule {
  id: string;
  name: string | null;
  cadence: Cadence;
  target: { type: "agent"; agentId: string } | { type: "new-agent"; config: { provider: string; cwd: string; model?: string; modeId?: string; thinkingOptionId?: string } };
  status: "active" | "paused" | "completed";
  nextRunAt: string | null;
  lastRunAt: string | null;
  /** Only in `scheduleInspect` replies. */
  runs?: { agentId: string | null; status: ScheduleRun["status"]; startedAt: string; endedAt?: string | null; output?: string | null; error?: string | null }[];
}

type Reply = { schedule?: Schedule | null; error?: string | null };

/** The schedule calls of the daemon's own client (the plugin SDK has no schedules). */
export interface ScheduleClient {
  scheduleList(): Promise<{ schedules: Schedule[]; error?: string | null }>;
  scheduleUpdate(options: { id: string; newAgentConfig: { provider: string; model: string | null; modeId: string | null; thinkingOptionId: string | null } }): Promise<Reply>;
  schedulePause(options: { id: string }): Promise<Reply>;
  scheduleResume(options: { id: string }): Promise<Reply>;
  scheduleRunOnce(options: { id: string }): Promise<Reply>;
  scheduleInspect(options: { id: string }): Promise<Reply>;
  close(): unknown;
}

// --- the daemon connection

let client: Promise<ScheduleClient> | null = null;

/** One client of this daemon for schedule calls, opened on first use; a failed open is retried on the next call. */
function schedules(): Promise<ScheduleClient> {
  client ??= connectDaemon("schedules").then(({ client }) => client as ScheduleClient);
  client.catch(() => (client = null));
  return client;
}

/** For tests: replaces the daemon connection. */
export function setScheduleClient(next: ScheduleClient | null) {
  client = next ? Promise.resolve(next) : null;
}

export function closeScheduleClient() {
  void client?.then((c) => c.close()).catch(() => {});
  client = null;
}

function ok<T extends Reply>(reply: T, what: string): Schedule {
  if (reply.error || !reply.schedule) throw new Error(reply.error || `Paseo returned no schedule for ${what}`);
  return reply.schedule;
}

// --- comparing harnesses

/** What Paseo lists for a provider, enough to spell out the defaults an unset field means. */
export interface ProviderInfo {
  defaultModel: string | null;
  models: Map<string, { levels: string[]; defaultThinking: string | null }>;
  modes: string[];
  defaultMode: string | null;
  /** The mode Paseo marks as unattended (runs without asking), if any. */
  unattendedMode: string | null;
}

export const rawHarness = (s: Schedule): Harness | null =>
  s.target.type === "new-agent"
    ? {
        provider: s.target.config.provider,
        model: s.target.config.model ?? null,
        modeId: s.target.config.modeId ?? null,
        thinkingOptionId: s.target.config.thinkingOptionId ?? null,
      }
    : null;

export const sameHarness = (a: Harness, b: Harness) =>
  a.provider === b.provider && a.model === b.model && a.modeId === b.modeId && a.thinkingOptionId === b.thinkingOptionId;

/**
 * Spells out every default: no model is the provider's default model, no mode its default mode (none for a provider
 * without modes), no thinking level the model's default (none for a model without levels). Two harnesses that run
 * the same way compare equal after this, whether a field was left unset or set to its default.
 */
export function normalize(h: Harness, info: ProviderInfo): Harness {
  const model = h.model ?? info.defaultModel;
  const m = model ? info.models.get(model) : undefined;
  return {
    provider: h.provider,
    model,
    modeId: info.modes.length ? (h.modeId ?? info.defaultMode) : null,
    thinkingOptionId: m && !m.levels.length ? null : (h.thinkingOptionId ?? m?.defaultThinking ?? null),
  };
}

/** Per schedule: the harness Homebot last saw or wrote, and why a custom one is custom. */
export interface ScheduleState {
  applied: Harness;
  /** "adopted": differed from the main chat when first seen; "edited": changed outside Homebot while following; "owner": set in the Bot panel. */
  note?: NonNullable<ScheduleRow["note"]>;
}

export type Decision =
  | { kind: "wait" } // never seen, and the main harness cannot be resolved yet: decide later
  | { kind: "adopt"; follow: boolean }
  | { kind: "flip" } // followed, but changed since Homebot's last write: now custom
  | { kind: "write"; harness: Harness }
  | { kind: "keep" };

/**
 * One schedule's next step. `normalized` is `raw` with defaults spelled out, `desired` the follow target likewise
 * (null when either cannot be resolved on this host). Conservative: a schedule seen for the first time follows
 * only if it already runs as the target, and a followed one that differs from the last write is left alone.
 */
export function decide(raw: Harness, normalized: Harness | null, state: ScheduleState | undefined, custom: boolean, desired: Harness | null): Decision {
  if (custom) return { kind: "keep" };
  if (!state) return desired && normalized ? { kind: "adopt", follow: sameHarness(normalized, desired) } : { kind: "wait" };
  if (!sameHarness(raw, state.applied)) return { kind: "flip" };
  // Unchanged since the last write: it takes the target, even when its old provider can no longer be looked up.
  if (desired && !sameHarness(normalized ?? raw, desired)) return { kind: "write", harness: desired };
  return { kind: "keep" };
}

/**
 * How a followed schedule gets its mode. "unattended" (the owner's choice): the provider's unattended mode, the one
 * Paseo marks `isUnattended` (Claude's Bypass, Codex's and Antigravity's Full access), since nobody is there to answer
 * a permission prompt; the main chat's mode when the provider marks none. "main": the main chat's mode as is.
 */
export type ModePolicy = "main" | "unattended";
export const MODE_POLICY: ModePolicy = "unattended";

/** The harness a followed schedule should have: the main chat's, with the mode `policy` picks. */
export function followHarness(main: Harness, info: ProviderInfo | null, policy: ModePolicy = MODE_POLICY): Harness {
  if (policy === "unattended" && info?.unattendedMode) return { ...main, modeId: info.unattendedMode };
  return main;
}

// --- cadence

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const NUMS = /^\d+(,\d+)*$/;
const pad = (n: string) => n.padStart(2, "0");

function days(dow: string) {
  if (dow === "*") return "Daily";
  if (dow === "1-5") return "Weekdays";
  if (dow === "0,6" || dow === "6,0") return "Weekends";
  if (!NUMS.test(dow)) return null;
  const names = dow.split(",").map((d) => DAYS[Number(d) % 7]);
  return names.includes(undefined as never) ? null : names.join(", ");
}

/** A schedule's cadence in words ("Daily at 08:00", "Weekdays at 09:00", "Dec 13 at 06:30"); unusual cron stays as is. */
export function describeCadence(c: Cadence, hostZone = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  if (c.type === "every") {
    const min = Math.round(c.everyMs / 60_000);
    if (min < 1) return `Every ${Math.round(c.everyMs / 1000)}s`;
    if (min % 1440 === 0) return min === 1440 ? "Every day" : `Every ${min / 1440} days`;
    if (min % 60 === 0) return min === 60 ? "Every hour" : `Every ${min / 60} hours`;
    return `Every ${min} min`;
  }
  const zone = c.timezone && c.timezone !== hostZone ? ` (${c.timezone})` : "";
  const f = c.expression.trim().split(/\s+/);
  if (f.length !== 5) return `cron ${c.expression}${zone}`;
  const [minute, hour, dom, month, dow] = f;
  let when: string | null = null;
  if (/^\d+$/.test(minute) && NUMS.test(hour)) {
    const times = hour.split(",").map((h) => `${pad(h)}:${pad(minute)}`).join(", ");
    let day: string | null = null;
    if (dom === "*" && month === "*") day = days(dow);
    else if (/^\d+$/.test(dom) && /^\d+$/.test(month) && dow === "*" && MONTHS[Number(month) - 1]) day = `${MONTHS[Number(month) - 1]} ${Number(dom)}`;
    else if (/^\d+$/.test(dom) && month === "*" && dow === "*") day = `Monthly on day ${Number(dom)}`;
    if (day) when = `${day} at ${times}`;
  } else if (/^\d+$/.test(minute) && hour === "*" && dom === "*" && month === "*" && dow === "*") {
    when = `Hourly at :${pad(minute)}`;
  } else if (/^\*\/\d+$/.test(minute) && hour === "*" && dom === "*" && month === "*" && dow === "*") {
    // Paseo's `--every 5m` is stored as `*/5 * * * *`.
    const n = Number(minute.slice(2));
    when = n === 1 ? "Every minute" : `Every ${n} min`;
  }
  return `${when ?? `cron ${c.expression}`}${zone}`;
}

// --- state files

const stateFile = (home: string) => join(home, ".homebot", "schedules.json");

export function readStates(home: string): Record<string, ScheduleState> {
  try {
    const json = JSON.parse(readFileSync(stateFile(home), "utf8"));
    return json && typeof json.schedules === "object" && json.schedules ? json.schedules : {};
  } catch {
    return {};
  }
}

function writeStates(home: string, states: Record<string, ScheduleState>) {
  mkdirSync(join(home, ".homebot"), { recursive: true });
  const file = stateFile(home);
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ version: 1, schedules: states }, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

/** Rewrites `customSchedules` in homebot.json (read again right before, so other keys written meanwhile stay). */
function writeCustom(home: string, ids: Set<string>) {
  const marker = readMarker(home);
  if (!marker) return;
  const next = [...ids].sort();
  const before = marker.customSchedules ?? [];
  if (next.length === before.length && next.every((id, i) => id === [...before].sort()[i])) return;
  const { customSchedules: _drop, ...rest } = marker;
  writeMarker(home, (next.length ? { ...rest, customSchedules: next } : rest) as HomebotJson);
}

// --- reconcile

/** One reconcile's view of what Paseo lists, fetched once per provider. */
function catalog(paseo: PaseoApi) {
  let snapshot: ReturnType<PaseoApi["providers"]["snapshot"]> | null = null;
  const infos = new Map<string, Promise<ProviderInfo | null>>();
  const load = async (provider: string): Promise<ProviderInfo | null> => {
    snapshot ??= paseo.providers.snapshot();
    const [{ models }, { entries }] = await Promise.all([paseo.providers.listModels(provider), snapshot]);
    if (!models?.length) return null;
    const entry = entries.find((e) => e.provider === provider);
    return {
      defaultModel: (models.find((m) => m.isDefault) ?? models[0]).id,
      models: new Map(
        models.map((m) => [
          m.id,
          { levels: (m.thinkingOptions ?? []).map((t) => t.id), defaultThinking: m.defaultThinkingOptionId ?? m.thinkingOptions?.find((t) => t.isDefault)?.id ?? null },
        ]),
      ),
      modes: (entry?.modes ?? []).map((m) => m.id),
      defaultMode: entry?.defaultModeId ?? null,
      // Listed by Paseo 0.21 and later.
      unattendedMode: (entry?.modes ?? []).find((m) => (m as { isUnattended?: boolean }).isUnattended)?.id ?? null,
    };
  };
  return (provider: string) => {
    if (!infos.has(provider)) infos.set(provider, load(provider).catch(() => null));
    return infos.get(provider)!;
  };
}

/** `homebot.json`'s main, or a schedule's harness, as Paseo checks it; with all defaults spelled out. */
async function resolve(paseo: PaseoApi, info: (provider: string) => Promise<ProviderInfo | null>, main: HomebotJson["main"]): Promise<Harness> {
  const config = await checkHarness(paseo, main);
  const slash = config.provider.indexOf("/");
  const provider = config.provider.slice(0, slash);
  const h = { provider, model: config.provider.slice(slash + 1), modeId: config.modeId ?? null, thinkingOptionId: config.thinkingOptionId ?? null };
  const known = await info(provider);
  return known ? normalize(h, known) : h;
}

const configOf = (h: Harness) => ({ provider: h.provider, model: h.model, modeId: h.modeId, thinkingOptionId: h.thinkingOptionId });

const locks = new Map<string, Promise<unknown>>();
function locked<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(home) ?? Promise.resolve()).then(fn);
  locks.set(
    home,
    run.catch(() => {}),
  );
  return run;
}

const isMine = (s: Schedule, home: string) => s.target.type === "new-agent" && canonical(s.target.config.cwd) === home;

/**
 * Brings a bot's schedules in line: adopts new ones, flips followed ones edited elsewhere to custom, writes the main
 * harness into followed ones that differ from it, and forgets deleted ones. Returns the bot's schedules as they are now.
 */
export interface ScheduleList {
  rows: ScheduleRow[];
  /** Why the main harness cannot be resolved on this host (nothing follows until it can). */
  mainError: string | null;
  /** What a followed schedule runs: the main chat's harness with the mode `MODE_POLICY` picks. */
  target: Harness | null;
  /** The target's mode is the provider's unattended mode (false: the provider marks none, so the main chat's). */
  targetUnattended: boolean;
  /** Only in lists made for the panel: runs recorded across the bot's schedules. */
  runCount?: number;
}

export function reconcile(paseo: PaseoApi, home: string): Promise<ScheduleList> {
  home = canonical(home);
  return locked(home, async () => {
    const api = await schedules();
    const listed = await api.scheduleList();
    if (listed.error) throw new Error(listed.error);
    const mine = listed.schedules.filter((s) => isMine(s, home));
    const marker = readMarker(home);
    if (!marker) throw new Error(`${home}/homebot.json is missing or invalid`);
    const info = catalog(paseo);
    let desired: Harness | null = null;
    let mainError: string | null = null;
    let targetUnattended = false;
    try {
      const main = await resolve(paseo, info, marker.main);
      const known = await info(main.provider);
      desired = followHarness(main, known);
      targetUnattended = !!known?.unattendedMode && desired.modeId === known.unattendedMode;
    } catch (error) {
      mainError = error instanceof Error ? error.message : String(error);
    }
    const before = readStates(home);
    const states: Record<string, ScheduleState> = {};
    const custom = new Set((marker.customSchedules ?? []).filter((id) => mine.some((s) => s.id === id)));
    const rows: ScheduleRow[] = [];
    for (let s of mine) {
      const raw = rawHarness(s)!;
      const known = await info(raw.provider);
      const normalized = known ? normalize(raw, known) : null;
      const state = before[s.id];
      const step = decide(raw, normalized, state, custom.has(s.id), desired);
      let shown = normalized ?? raw;
      if (step.kind === "adopt") {
        if (!step.follow) custom.add(s.id);
        states[s.id] = { applied: raw, ...(step.follow ? {} : { note: "adopted" as const }) };
      } else if (step.kind === "flip") {
        custom.add(s.id);
        states[s.id] = { applied: raw, note: "edited" };
        console.log(`[homebot] schedule ${s.id} was edited outside Homebot; it keeps its own harness now`);
      } else if (step.kind === "write") {
        try {
          // Read again just before writing: an edit made while providers were being looked up wins (Paseo has no
          // conditional update, so only the daemon round-trip is left uncovered).
          const fresh = ok(await api.scheduleInspect({ id: s.id }), s.id);
          const now = rawHarness(fresh);
          if (!now || !isMine(fresh, home) || !sameHarness(now, state!.applied)) {
            custom.add(s.id);
            states[s.id] = { applied: now ?? raw, note: "edited" };
            rows.push(rowOf(fresh, now ?? raw, custom, states));
            console.log(`[homebot] schedule ${s.id} was edited outside Homebot; it keeps its own harness now`);
            continue;
          }
          s = ok(await api.scheduleUpdate({ id: s.id, newAgentConfig: configOf(step.harness) }), s.id);
          states[s.id] = { applied: rawHarness(s)! };
          shown = step.harness;
          console.log(`[homebot] schedule ${s.id} now follows the main chat: ${step.harness.provider}/${step.harness.model}`);
        } catch (error) {
          states[s.id] = state!;
          console.error(`[homebot] schedule ${s.id} update failed:`, String(error));
        }
      } else if (step.kind === "keep") {
        states[s.id] = custom.has(s.id) ? { applied: raw, note: state?.note ?? "owner" } : state!;
      }
      rows.push(rowOf(s, shown, custom, states, step.kind === "wait"));
    }
    if (JSON.stringify(states) !== JSON.stringify(before)) writeStates(home, states);
    writeCustom(home, custom);
    return { rows, mainError, target: desired, targetUnattended };
  });
}

function rowOf(s: Schedule, shown: Harness, custom: Set<string>, states: Record<string, ScheduleState>, pending = false): ScheduleRow {
  return {
    id: s.id,
    name: s.name,
    cadence: describeCadence(s.cadence),
    status: s.status,
    nextRunAt: s.nextRunAt,
    lastRunAt: s.lastRunAt,
    harness: shown,
    stored: rawHarness(s)!,
    follow: !custom.has(s.id),
    note: custom.has(s.id) ? (states[s.id]?.note ?? "owner") : null,
    pending,
  };
}

// --- the Bot panel's calls

async function homeOf(paseo: PaseoApi, botId: string) {
  return canonical((await findBot(paseo, botId)).meta.home);
}

async function mineOrThrow(api: ScheduleClient, home: string, scheduleId: string) {
  const listed = await api.scheduleList();
  if (listed.error) throw new Error(listed.error);
  const s = listed.schedules.find((x) => x.id === scheduleId);
  if (!s || !isMine(s, home)) throw new Error(`Schedule ${scheduleId} does not run in this bot's home`);
  return s;
}

/** How long Run now waits for Paseo before answering with the run in progress. */
export const RUN_WAIT_MS = 2000;

/** Runs shown per schedule in the panel. */
export const RUNS_SHOWN = 5;

/** The panel's list: the reconciled schedules, each with its latest runs (matched by schedule id, so renames keep them). */
export async function panelList(paseo: PaseoApi, home: string): Promise<ScheduleList> {
  const list = await reconcile(paseo, home);
  const api = await schedules();
  let runCount = 0;
  const rows = await Promise.all(
    list.rows.map(async (row) => {
      const all = await runsOf(api, row.id);
      runCount += all.length;
      const runs = all.slice(-RUNS_SHOWN).map(({ agentId, status, startedAt }) => ({ agentId: agentId ?? null, status, startedAt }));
      return { ...row, runs };
    }),
  );
  return { ...list, rows, runCount };
}

/** A schedule's recorded runs, oldest first (none if it cannot be read). */
async function runsOf(api: ScheduleClient, id: string) {
  const reply = await api.scheduleInspect({ id }).catch(() => null);
  return [...(reply?.schedule?.runs ?? [])].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

const firstLine = (text: string | null | undefined) => text?.split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 200) ?? null;

/** The History modal's list: every run of the bot's schedules (ended ones included), newest first. */
export async function scheduleRuns(paseo: PaseoApi, botId: string, scheduleId: string | null, limit: number) {
  const home = await homeOf(paseo, botId);
  const api = await schedules();
  const listed = await api.scheduleList();
  if (listed.error) throw new Error(listed.error);
  const mine = listed.schedules.filter((s) => isMine(s, home));
  const perSchedule = await Promise.all(mine.map(async (s) => ({ s, runs: await runsOf(api, s.id) })));
  const withRuns = perSchedule.filter((x) => x.runs.length);
  const all = withRuns
    .filter((x) => !scheduleId || x.s.id === scheduleId)
    .flatMap(({ s, runs }) =>
      runs.map((r) => ({
        scheduleId: s.id,
        agentId: r.agentId ?? null,
        status: r.status,
        startedAt: r.startedAt,
        endedAt: r.endedAt ?? null,
        summary: firstLine(r.status === "failed" ? (r.error ?? r.output) : r.output),
      })),
    )
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return { runs: all.slice(0, limit), total: all.length, schedules: withRuns.map(({ s }) => ({ id: s.id, name: s.name })) };
}

export async function botSchedules(paseo: PaseoApi, botId: string) {
  return panelList(paseo, await homeOf(paseo, botId));
}

/** Follow: write the main harness now. Custom: keep what the schedule has. */
export async function setScheduleFollow(paseo: PaseoApi, botId: string, scheduleId: string, follow: boolean) {
  const home = await homeOf(paseo, botId);
  await locked(home, async () => {
    const api = await schedules();
    const s = await mineOrThrow(api, home, scheduleId);
    const marker = readMarker(home);
    if (!marker) throw new Error(`${home}/homebot.json is missing or invalid`);
    const custom = new Set(marker.customSchedules ?? []);
    const states = readStates(home);
    if (follow) {
      const info = catalog(paseo);
      const main = await resolve(paseo, info, marker.main);
      const desired = followHarness(main, await info(main.provider));
      const updated = ok(await api.scheduleUpdate({ id: s.id, newAgentConfig: configOf(desired) }), s.id);
      custom.delete(s.id);
      states[s.id] = { applied: rawHarness(updated)! };
    } else {
      custom.add(s.id);
      states[s.id] = { applied: rawHarness(s)!, note: "owner" };
    }
    writeStates(home, states);
    writeCustom(home, custom);
  });
  return panelList(paseo, home);
}

/**
 * A custom harness, checked on this host and written into the Paseo schedule as Paseo's schedule page would.
 * `modeId` null keeps the schedule's mode within the same provider; another provider gets Claude's Auto or its own default.
 */
export async function setScheduleHarness(
  paseo: PaseoApi,
  botId: string,
  scheduleId: string,
  h: { provider: string; model: string | null; thinking: string | null; modeId: string | null },
) {
  const { provider, model, thinking } = h;
  const home = await homeOf(paseo, botId);
  await locked(home, async () => {
    const api = await schedules();
    const s = await mineOrThrow(api, home, scheduleId);
    const raw = rawHarness(s)!;
    const keep = h.modeId ?? (raw.provider === provider ? (raw.modeId ?? undefined) : undefined);
    const harness = await resolve(paseo, catalog(paseo), mainFor(provider, model, keep, thinking));
    // Checked against what Paseo lists, but a "Default" model or thinking level stays unset, as in Paseo's schedule page.
    const stored = { ...harness, model: model ? harness.model : null, thinkingOptionId: thinking ? harness.thinkingOptionId : null };
    const updated = ok(await api.scheduleUpdate({ id: s.id, newAgentConfig: configOf(stored) }), s.id);
    const marker = readMarker(home);
    const custom = new Set(marker?.customSchedules ?? []);
    custom.add(s.id);
    const states = readStates(home);
    states[s.id] = { applied: rawHarness(updated)!, note: "owner" };
    writeStates(home, states);
    writeCustom(home, custom);
  });
  return panelList(paseo, home);
}

export async function scheduleAction(paseo: PaseoApi, botId: string, scheduleId: string, action: "pause" | "resume" | "run") {
  const home = await homeOf(paseo, botId);
  const api = await schedules();
  await mineOrThrow(api, home, scheduleId);
  if (action === "run") {
    // Paseo answers run-once when the run ends. Wait only long enough to catch a refusal, then show it running.
    const started = api.scheduleRunOnce({ id: scheduleId }).then((reply) => ok(reply, scheduleId));
    started.catch((error) => console.error(`[homebot] run of schedule ${scheduleId} failed:`, String(error)));
    await Promise.race([started, new Promise((resolve) => setTimeout(resolve, RUN_WAIT_MS))]);
    return panelList(paseo, home);
  }
  ok(await (action === "pause" ? api.schedulePause({ id: scheduleId }) : api.scheduleResume({ id: scheduleId })), scheduleId);
  return panelList(paseo, home);
}

// --- background sync: plugin start, then every few minutes, catching hand edits of homebot.json or of schedules

const SYNC_MS = 10 * 60_000;

export async function reconcileAll(paseo: PaseoApi) {
  for (const w of await listWorkspaces(paseo)) {
    const meta = botMetaOf(w.metadata);
    if (!meta || !existsSync(join(meta.home, "homebot.json"))) continue;
    await reconcile(paseo, meta.home).catch((error) => console.error(`[homebot] schedules of ${meta.botId}:`, String(error)));
  }
}

export function startScheduleSync() {
  const run = () => {
    const paseo = currentHandle();
    if (paseo) void reconcileAll(paseo).catch((error) => console.error("[homebot] schedule sync failed:", String(error)));
  };
  const timer = setInterval(run, SYNC_MS);
  timer.unref?.();
  const first = setTimeout(run, 20_000);
  first.unref?.();
  return () => {
    clearInterval(timer);
    clearTimeout(first);
    closeScheduleClient();
  };
}

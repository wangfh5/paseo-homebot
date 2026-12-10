// Nightly AutoDream memory tidy-up: exports recent chats and a copy of memory/ into an isolated
// staging workspace, runs a background agent to consolidate and rewrite topic wikis + MEMORY.md,
// validates safety rails & concurrency, saves a full-directory snapshot, and commits atomically.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { botMetaOf } from "../shared/rpc";
import type { TidyFileChange, TidyStatus, TidySummary } from "../shared/rpc";
import { FLUSH_PROMPT, listWorkspaces, mainConfig } from "./bots";
import {
  DREAM_CHATS,
  DREAM_FAILURES,
  type DreamChat,
  type Staging,
  cleanupStaging,
  dreamPrompt,
  ensureTidyLog,
  extractNote,
  hashMemoryTree,
  prepareStaging,
  pruneSnapshots,
  restoreSnapshot,
  saveSnapshot,
  snapshotExists,
  snapshotPath,
  syncMemoryTree,
  validateDream,
} from "./dream";
import { type PaseoApi, currentHandle } from "./handle";
import { type HomebotJson, mainProvider, readMarker, writeMarker } from "./home";
import { type Change, apply, dateOf, diff, facts, factText, keyOf, undoChange } from "./memory-lines";
import { FAILURES_TO_TURN_OFF, type Setting, due, failuresInARow } from "./tidy-schedule";

const TICK_MS = 5 * 60_000;
/** A tidy-up still going after this long is stopped and recorded as failed. */
const RUN_LIMIT_MS = 10 * 60_000;
/** Its chats are read back this far the first time. */
const FIRST_LOOKBACK_MS = 24 * 60 * 60_000;
/** Tidy-ups running at once across bots. */
const CONCURRENCY = 2;
const KEEP_MS = 90 * 24 * 60 * 60_000;
const MAX_RUNS = 30;
/** The label on a tidy-up's own agent; its value is the bot id. */
const TIDY_LABEL = "homebot.tidy";
/** Agent metadata that keeps the tidy-up's conversation from being stamped as a bot chat. */
export const TIDY_KEY = "homebotTidy";

interface Run {
  id: string;
  by: "night" | "now";
  startedAt: number;
  endedAt?: number;
  chats?: number;
  error?: string;
  asleep?: boolean;
  changed?: boolean;
}
interface Row {
  id: string;
  at: number;
  by: "tidy-up" | "undo";
  /** For an Undo row: the row it took back. */
  of?: string;
  change: Change;
  /** Snapshot ID under <home>/.homebot/snapshots/ holding the pre-change memory/ tree. */
  snapshotId?: string;
  /** Content hash of memory/ right after this row was applied, to detect later edits. */
  afterHash?: string;
  /** Non-MEMORY.md files added, updated, or removed under memory/. */
  files?: TidyFileChange[];
  /** Concise note from the consolidation run. */
  note?: string;
}
interface State {
  /** Chats are read from here on: when the last tidy-up that applied started. */
  through?: number;
  /** Before any tidy-up applied: where the first one read its chats from, so a failure never moves it later. */
  firstFrom?: number;
  /** When a night found nothing new to tidy, so it waits for the next night. */
  checkedAt?: number;
  /** When this host first offered the tidy-up to the bot; no night before it is caught up. */
  offeredAt?: number;
  runs: Run[];
  /** The last tidy-up that changed something, for its summary. */
  last?: TidySummary;
  /** Each change the tidy-up (or its Undo) made to memory/, oldest first. */
  history: Row[];
  /** The failure that turned it off, after too many in a row. */
  turnedOff?: string;
}

/** Tidy-ups in progress in this daemon, by bot. */
const active = new Map<string, Promise<void>>();

// --- state, in <home>/.homebot/tidy.json

const stateFile = (home: string) => join(home, ".homebot", "tidy.json");

function readState(home: string): State {
  try {
    const json = JSON.parse(readFileSync(stateFile(home), "utf8"));
    if (json && typeof json === "object") return { ...json, runs: json.runs ?? [], history: json.history ?? [] };
  } catch {}
  return { runs: [], history: [] };
}

/** Read-modify-write; a run this daemon no longer has going (a restart, a reload) is closed as unfinished. */
function updateState(home: string, botId: string, fn: (s: State) => void) {
  const state = readState(home);
  if (!active.has(botId)) for (const r of state.runs) if (r.endedAt === undefined) Object.assign(r, { endedAt: Date.now(), error: "The tidy-up was cut off before it finished." });
  fn(state);
  state.runs = state.runs.slice(-MAX_RUNS);
  state.history = state.history.filter((r) => Date.now() - r.at < KEEP_MS);
  mkdirSync(join(home, ".homebot"), { recursive: true });
  const file = stateFile(home);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
  return state;
}

function settingOf(marker: HomebotJson): Setting {
  const t = marker.tidyUp;
  return { on: t?.on !== false, every: t?.every === "week" ? "week" : "night", ...(t?.since !== undefined ? { since: t.since } : {}) };
}

/** None of the bot's chats is running a turn: the tidy-up reads whole turns and writes alone. */
async function busy(paseo: PaseoApi, botId: string) {
  const { entries } = await paseo.agents.list({ page: { limit: 200 } });
  return entries.some(({ agent }) => botMetaOf(agent.metadata)?.botId === botId && (agent.status === "running" || agent.status === "initializing"));
}

// --- what it reads

type Entry = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>>["entries"][number];

const unesc = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** A Slack frame's owner text, without its thread context. */
const SLACK_FRAME = /<channel source="slack"[^>]*>\n(?:<context[^>]*>[\s\S]*?<\/context>\n)?([\s\S]*?)\n<\/channel>/g;

/**
 * The owner's words in a user message, or null for one the owner did not type: homebot's retire flush, a
 * slash command. A Slack frame (homebot-channels) gives only its body, never the thread's other messages.
 */
export function ownerText(text: string): string | null {
  const t = text.trim();
  if (!t || t === FLUSH_PROMPT || /^\/[a-z][\w-]*(\s|$)/i.test(t)) return null;
  if (!t.includes('<channel source="slack"')) return t;
  const bodies = [...t.matchAll(SLACK_FRAME)].map((m) => unesc(m[1]!).trim()).filter(Boolean);
  return bodies.length ? bodies.join("\n") : null;
}

/**
 * The owner's own messages since `since`, and the bot's replies in turns only the owner asked: a turn that
 * also took a worker's notice or another agent's message gives nothing of the bot's, so what another sender
 * said never comes back as the bot's own words.
 */
export function chatLines(entries: Entry[], since: number): DreamChat["lines"] {
  const owner = new Set<string>();
  const other = new Set<string>();
  for (const e of entries) {
    if (!e.turnId) continue;
    if (e.item.type === "user_message") (ownerText(e.item.text) !== null ? owner : other).add(e.turnId);
    if (e.item.type === "tool_call" && e.item.callId.startsWith("paseo-agent-message:")) other.add(e.turnId);
  }
  return entries.flatMap((e): DreamChat["lines"] => {
    if (Date.parse(e.timestamp) < since) return [];
    if (e.item.type === "user_message") {
      const text = ownerText(e.item.text);
      return text ? [{ by: "owner", text }] : [];
    }
    const reply = e.item.type === "assistant_message" && !!e.turnId && owner.has(e.turnId) && !other.has(e.turnId);
    const text = e.item.type === "assistant_message" ? e.item.text.trim() : "";
    return reply && text ? [{ by: "bot", text }] : [];
  });
}

async function readSince(paseo: PaseoApi, agentId: string, since: number) {
  const timeline = paseo.agents.ref(agentId).timeline;
  let page = await timeline.refetch({ direction: "tail", limit: 200 });
  let entries = page.entries;
  for (let i = 0; i < 10 && page.hasOlder && page.startCursor && Date.parse(entries[0]?.timestamp ?? "") >= since; i++) {
    page = await timeline.refetch({ direction: "before", cursor: page.startCursor, limit: 200 });
    entries = [...page.entries, ...entries];
  }
  return entries;
}

/** The bot's main, previous and side chats (Slack ones too) spoken in since `since`, newest first. */
async function chatsSince(paseo: PaseoApi, botId: string, since: number): Promise<DreamChat[]> {
  const { entries } = await paseo.agents.list({ filter: { includeArchived: true }, sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 200 } });
  const chats: DreamChat[] = [];
  for (const { agent } of entries) {
    if (chats.length >= DREAM_CHATS.max || Date.parse(agent.updatedAt) < since) break;
    const hb = botMetaOf(agent.metadata);
    if (hb?.botId !== botId || !["main", "previous", "side"].includes(hb.role ?? "")) continue;
    const lines = chatLines(await readSince(paseo, agent.id, since), since);
    if (lines.length) chats.push({ title: agent.title ?? null, lines });
  }
  return chats;
}

function readText(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

// --- the AutoDream run

class Failed extends Error {}

/**
 * The AutoDream run uses the main chat's provider, model and thinking option, with unattended file-editing
 * access scoped inside the isolated staging directory (`cwd`):
 * - Claude Code: `acceptEdits` + built-in file tools only (`Read,Edit,Write,Glob,Grep`, no Bash/Web/MCP).
 * - Codex: `workspace-write` sandbox locked to `cwd`, `approval_policy: "never"`, `web_search: "disabled"`.
 * - Antigravity: `full-access` (staging is outside `<home>` and post-run guards verify `<home>` integrity).
 * - Any other harness (pi, opencode, etc.): base config in staging `cwd`.
 */
async function dreamConfig(paseo: PaseoApi, marker: HomebotJson) {
  const { provider, thinkingOptionId } = await mainConfig(paseo, marker);
  const base = { provider, ...(thinkingOptionId ? { thinkingOptionId } : {}) };
  switch (mainProvider(marker)) {
    case "claude":
      return { ...base, modeId: "acceptEdits", options: { extraArgs: { tools: "Read,Edit,Write,Glob,Grep", disallowedTools: "mcp__*" } } };
    case "codex":
      return { ...base, options: { sandbox_mode: "workspace-write", approval_policy: "never", web_search: "disabled" } };
    case "antigravity":
      return { ...base, modeId: "accept-edits" };
    default:
      return base;
  }
}

/** Runs the AutoDream background agent inside the isolated staging directory and archives it afterwards. */
async function runDreamAgent(paseo: PaseoApi, botId: string, home: string, stagingDir: string, prompt: string) {
  const marker = readMarker(home);
  if (!marker) throw new Failed("homebot.json is missing or invalid.");
  let agent;
  try {
    agent = await paseo.agents.create({
      config: await dreamConfig(paseo, marker),
      cwd: stagingDir,
      title: "Tidy-up",
      background: true,
      labels: { [TIDY_LABEL]: botId },
      metadata: { [TIDY_KEY]: botId },
    });
  } catch (error) {
    throw new Failed(`The tidy-up could not start: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const result = await agent.run(prompt, { timeoutMs: RUN_LIMIT_MS });
    if (result.status === "timeout") throw new Failed(`The tidy-up ran past its ${RUN_LIMIT_MS / 60_000} minutes.`);
    if (result.status !== "idle") throw new Failed(`The tidy-up's turn did not finish${result.error ? `: ${result.error}` : "."}`);
    return result.lastMessage ?? "";
  } finally {
    const workspaceId = agent.workspaceId;
    await agent.archive().catch((error) => console.error("[homebot] tidy-up archive failed:", String(error)));
    // Paseo gives a background agent its own background workspace in the staging project: archive it too.
    const ws = workspaceId ? await paseo.workspaces.ref(workspaceId).refresh().catch(() => null) : null;
    if (ws && ws.background && !botMetaOf(ws.metadata) && !ws.archivingAt) await paseo.workspaces.archive(workspaceId!).catch(() => {});
  }
}

function pinnedSnapshots(history: readonly Row[]): Set<string> {
  const ids = new Set<string>();
  for (const r of history.slice(-10)) {
    if (r.snapshotId) ids.add(r.snapshotId);
  }
  return ids;
}

interface AppliedDream {
  changed: boolean;
  rowId: string;
  afterHash?: string;
  made: Change;
  files: TidyFileChange[];
  note: string;
  summary: Omit<TidySummary, "at" | "tookMs" | "chats" | "rowId">;
}

async function tidy(paseo: PaseoApi, botId: string, home: string, by: Run["by"]) {
  const startedAt = Date.now();
  const state = readState(home);
  const from = state.through ?? state.firstFrom ?? startedAt - FIRST_LOOKBACK_MS;
  // Before any run applied, where reading starts is kept first, so a run that fails never moves it later.
  if (state.through === undefined && state.firstFrom === undefined) updateState(home, botId, (s) => (s.firstFrom = from));
  let chats: DreamChat[];
  try {
    chats = await chatsSince(paseo, botId, from);
  } catch (error) {
    console.error("[homebot] tidy-up could not read its chats:", String(error));
    // Unread chats are never skipped: the watermark stays, and a scheduled run tries again on a later tick.
    if (by === "now") updateState(home, botId, (s) => s.runs.push({ id: randomUUID(), by, startedAt, endedAt: Date.now(), error: "The tidy-up could not read its chats." }));
    return;
  }
  if (!chats.length && by === "night") {
    updateState(home, botId, (s) => (s.checkedAt = startedAt));
    return;
  }
  const run: Run = { id: randomUUID(), by, startedAt, chats: chats.length };
  updateState(home, botId, (s) => void s.runs.push(run));
  // A clock that stops while the host sleeps: a run that fails while it slept is missed, not failed.
  const awake = performance.now();
  const slept = () => Date.now() - startedAt - (performance.now() - awake) > 60_000;
  let outcome: Partial<Run>;
  let done: AppliedDream | null = null;
  let staging: Staging | undefined;
  try {
    staging = prepareStaging(home, botId, chats);
    const rowId = randomUUID();
    // Save a pre-run backup snapshot before launching the agent so even an aborted/refused run is recoverable.
    saveSnapshot(home, rowId, staging.beforeFiles);
    const today = dateOf(startedAt);
    const prompt = dreamPrompt(home, staging, today);
    const reply = await runDreamAgent(paseo, botId, home, staging.dir, prompt);
    const validated = validateDream(home, staging);
    if ("refused" in validated) throw new Failed(validated.refused);
    const { result } = validated;
    const note = extractNote(reply);
    let afterHash: string | undefined;
    if (result.changed) {
      ensureTidyLog(
        staging.beforeFiles,
        result.candidate,
        {
          today,
          chats: chats.length,
          added: result.memoryDiff.added.length,
          removed: result.memoryDiff.removed.length,
          files: result.files,
          note,
        },
        staging.skippedPaths,
      );
      syncMemoryTree(home, result.candidate, staging.beforeFiles);
      afterHash = hashMemoryTree(join(home, "memory"));
    } else {
      rmSync(snapshotPath(home, rowId), { recursive: true, force: true });
    }
    const beforeArchiveFacts = facts(staging.beforeFiles.get("archive.md") ?? "").length;
    const afterArchiveFacts = facts(result.candidate.get("archive.md") ?? "").length;
    done = {
      changed: result.changed,
      rowId,
      afterHash,
      made: result.memoryDiff,
      files: result.files,
      note,
      summary: {
        ...(note ? { note } : {}),
        files: result.files,
        learned: result.memoryDiff.added.map((l) => factText(l.line)),
        replaced: result.memoryDiff.removed.map((l) => factText(l.line)),
        filed: [],
        moved: Math.max(0, afterArchiveFacts - beforeArchiveFacts),
        merged: 0,
        refreshed: result.refreshed,
        dropped: result.dropped,
      },
    };
    outcome = { changed: result.changed };
  } catch (error) {
    if (!(error instanceof Failed)) console.error(`[homebot] tidy-up ${botId} failed:`, error);
    const message = error instanceof Failed ? error.message : "The tidy-up could not be applied.";
    const transient = slept() || message === DREAM_FAILURES.concurrentChange;
    outcome = slept()
      ? { error: "The host slept during the tidy-up; it tries again.", asleep: true }
      : { error: message, ...(transient ? { asleep: true } : {}) };
  } finally {
    if (staging) cleanupStaging(staging.dir);
  }
  const state2 = updateState(home, botId, (s) => {
    const r = s.runs.find((x) => x.id === run.id);
    if (r) Object.assign(r, { endedAt: Date.now(), ...outcome });
    if (!done) return;
    // A tidy-up that applied moves the chats it read behind it.
    s.through = startedAt;
    delete s.firstFrom;
    if (!done.changed) return;
    const row: Row = {
      id: done.rowId,
      at: Date.now(),
      by: "tidy-up",
      change: done.made,
      snapshotId: done.rowId,
      ...(done.afterHash ? { afterHash: done.afterHash } : {}),
      files: done.files,
      ...(done.note ? { note: done.note } : {}),
    };
    s.history.push(row);
    s.last = { at: Date.now(), tookMs: Date.now() - startedAt, chats: chats.length, rowId: row.id, ...done.summary };
  });
  pruneSnapshots(home, pinnedSnapshots(state2.history));
  console.log(
    `[homebot] tidy-up ${botId}: ${outcome.error ?? `${chats.length} chats, +${done?.made.added.length ?? 0} −${done?.made.removed.length ?? 0}, ${done?.files.length ?? 0} files`}`,
  );
  // Too many failures in a row turn it off; turning it on again starts a new streak.
  const marker = readMarker(home);
  if (outcome.error && !outcome.asleep && marker && failuresInARow(state2.runs, settingOf(marker).since) >= FAILURES_TO_TURN_OFF) {
    writeMarker(home, { ...marker, tidyUp: { ...settingOf(marker), on: false } });
    updateState(home, botId, (s) => (s.turnedOff = outcome.error));
  }
}

function start(paseo: PaseoApi, botId: string, home: string, by: Run["by"]) {
  // Held from before anything is awaited until the run ends, so a nightly run and Tidy now can't both start.
  active.set(botId, Promise.resolve());
  const job = tidy(paseo, botId, home, by)
    .catch((error) => console.error("[homebot] tidy-up failed:", String(error)))
    .finally(() => active.delete(botId));
  active.set(botId, job);
  return job;
}

// --- the timer, and what the Bot panel calls

let ticking = false;
async function tick() {
  const paseo = currentHandle();
  if (!paseo || ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    for (const w of await listWorkspaces(paseo)) {
      const hb = botMetaOf(w.metadata);
      const marker = hb && readMarker(hb.home);
      if (!hb || !marker) continue;
      let state = readState(hb.home);
      // Offered from the first time this host sees the bot: its first run is the next night's.
      if (state.offeredAt === undefined) state = updateState(hb.home, hb.botId, (s) => (s.offeredAt = now));
      if (active.has(hb.botId) || active.size >= CONCURRENCY || !due(state, settingOf(marker), hb.botId, now) || (await busy(paseo, hb.botId))) continue;
      void start(paseo, hb.botId, hb.home, "night");
    }
    // A tidy-up conversation a restart left behind (background agents are listed only when asked for).
    for (const { agent } of (await paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 200 } })).entries) {
      const botId = agent.labels?.[TIDY_LABEL];
      if (botId && !active.has(botId)) await paseo.agents.ref(agent.id).archive().catch(() => {});
    }
  } finally {
    ticking = false;
  }
}

let timer: ReturnType<typeof setInterval> | undefined;
export function startTidyTimer() {
  const run = () => void tick().catch((error) => console.error("[homebot] tidy-up tick failed:", String(error)));
  timer = setInterval(run, TICK_MS);
  timer.unref?.();
  setTimeout(run, 30_000).unref?.();
  return () => clearInterval(timer);
}

export function tidyStatus(botId: string, home: string): TidyStatus {
  const marker = readMarker(home);
  const setting = marker ? settingOf(marker) : { on: false, every: "night" as const };
  const state = readState(home);
  const run = state.runs.findLast((r) => r.endedAt !== undefined);
  const undone = new Set(state.history.flatMap((r) => (r.of ? [r.of] : [])));
  const latest = state.history.at(-1);
  const liveHash = hashMemoryTree(join(home, "memory"));
  return {
    on: setting.on,
    every: setting.every,
    running: active.has(botId),
    turnedOff: !setting.on && state.turnedOff ? state.turnedOff : null,
    last: state.last ?? null,
    lastRun: run ? { at: run.endedAt!, by: run.by, chats: run.chats ?? 0, changed: !!run.changed, error: run.error ?? null } : null,
    history: state.history
      .slice(-10)
      .reverse()
      .map((r) => {
        if (r.snapshotId) {
          const hasSnap = snapshotExists(home, r.snapshotId);
          const atSnapshot = hasSnap && latest?.by === "undo" && latest.of === r.id && latest.afterHash === liveHash;
          const overwritesNewer = hasSnap && (r.id !== latest?.id || !r.afterHash || r.afterHash !== liveHash);
          return {
            id: r.id,
            at: r.at,
            by: r.by ?? "tidy-up",
            added: r.change.added.map((l) => l.line),
            removed: r.change.removed.map((l) => l.line),
            undone: false,
            ...(r.note ? { note: r.note } : {}),
            ...(r.files?.length ? { files: r.files } : {}),
            ...(hasSnap ? { snapshot: true } : { snapshotExpired: true }),
            ...(atSnapshot ? { atSnapshot: true } : {}),
            ...(overwritesNewer ? { overwritesNewer: true } : {}),
          };
        }
        return {
          id: r.id,
          at: r.at,
          by: r.by ?? "tidy-up",
          added: r.change.added.map((l) => l.line),
          removed: r.change.removed.map((l) => l.line),
          undone: undone.has(r.id),
          ...(r.note ? { note: r.note } : {}),
          ...(r.files?.length ? { files: r.files } : {}),
        };
      }),
  };
}

export async function tidyNow(paseo: PaseoApi, botId: string, home: string) {
  if (active.has(botId)) throw new Error("A tidy-up is already running.");
  if (await busy(paseo, botId)) throw new Error("A chat of this bot is working; try again when it is idle.");
  void start(paseo, botId, home, "now");
  return { accepted: true as const };
}

/**
 * Full-directory snapshot Undo for AutoDream rows (restores the whole memory/ folder from
 * `.homebot/snapshots/<snapshotId>/`, saving a backup snapshot so Undo itself can be undone).
 * Falls back to Orca's line-level Undo on MEMORY.md for legacy rows created before snapshots.
 */
export async function tidyUndo(paseo: PaseoApi, botId: string, home: string, rowId: string) {
  if (active.has(botId)) throw new Error("A tidy-up is running; undo when it is done.");
  if (await busy(paseo, botId)) throw new Error("A chat of this bot is working; try again when it is idle.");
  const rows = readState(home).history;
  const index = rows.findIndex((r) => r.id === rowId);
  const row = rows[index];
  if (!row) throw new Error("That change is no longer in the history.");

  if (row.snapshotId) {
    if (!snapshotExists(home, row.snapshotId)) throw new Error("The snapshot for this change has expired.");
    const latest = rows.at(-1);
    const liveHash = hashMemoryTree(join(home, "memory"));
    if (latest?.by === "undo" && latest.of === rowId && latest.afterHash === liveHash) {
      throw new Error("Already restored to this snapshot.");
    }
    const undoId = randomUUID();
    const restored = restoreSnapshot(home, row.snapshotId, undoId);
    const afterHash = hashMemoryTree(join(home, "memory"));
    const made = diff(restored.beforeMemory, restored.afterMemory);
    const state2 = updateState(home, botId, (s) => {
      s.history.push({
        id: undoId,
        at: Date.now(),
        by: "undo",
        of: rowId,
        change: made,
        snapshotId: undoId,
        afterHash,
        files: restored.files,
      });
    });
    pruneSnapshots(home, pinnedSnapshots(state2.history));
    return { ok: true as const };
  }

  if (rows.some((r) => r.of === rowId)) throw new Error("Already undone.");

  const later = new Set(rows.slice(index + 1).flatMap((r) => [...r.change.added, ...r.change.removed].flatMap((l) => keyOf(l.line) ?? [])));
  const file = join(home, "memory", "MEMORY.md");
  const live = readText(file) ?? "";
  const next = apply(live, undoChange(row.change, live, later));
  if (next === live) throw new Error("Nothing of that change is left to undo.");
  writeFileSync(file, next);
  updateState(home, botId, (s) => void s.history.push({ id: randomUUID(), at: Date.now(), by: "undo", of: rowId, change: diff(live, next) }));
  return { ok: true as const };
}

/** The panel's switch and cadence; turning it on starts a new failure streak and catches up no earlier night. */
export function setTidy(botId: string, home: string, patch: { on?: boolean; every?: "night" | "week" }) {
  const marker = readMarker(home);
  if (!marker) throw new Error("homebot.json is missing or invalid.");
  const current = settingOf(marker);
  const on = patch.on ?? current.on;
  const since = on && !current.on ? Date.now() : current.since;
  writeMarker(home, { ...marker, tidyUp: { on, every: patch.every ?? current.every, ...(since !== undefined ? { since } : {}) } });
  if (on) updateState(home, botId, (s) => void delete s.turnedOff);
  return { ok: true as const };
}

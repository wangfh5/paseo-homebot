// Nightly AutoDream memory tidy-up: exports recent chats and a copy of memory/ into an isolated
// staging workspace, runs a background agent to consolidate and rewrite topic wikis + MEMORY.md,
// validates safety rails & concurrency, and commits per-change records under `.homebot/changes/<id>/`.
// `.homebot/tidy.json` (v2) stores only compact scheduler state; diffs are computed on demand by `bot.tidy.history`.
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { diffCounts, groupMemoryDiff } from "../shared/memory-diff";
import { botMetaOf } from "../shared/rpc";
import type { TidyHistoryRow, TidyStatus, TidySummary } from "../shared/rpc";
import { FLUSH_PROMPT, findBot, listWorkspaces, mainConfig } from "./bots";
import {
  type ChangeRecord,
  DREAM_CHATS,
  DREAM_FAILURES,
  type DreamChat,
  type LegacyV1Last,
  type LegacyV1Row,
  type Staging,
  changeMemoryLines,
  cleanupStaging,
  commitChangeRecord,
  dreamPrompt,
  ensureTidyLog,
  extractNote,
  hasBeforeSnapshot,
  hashMemoryMap,
  hashMemoryTree,
  listChanges,
  migrateLegacyHistory,
  oversizePrompt,
  prepareStaging,
  pruneChanges,
  readChangeRecord,
  readMemoryTree,
  removeChangeDir,
  restoreChange,
  restructurePrompt,
  rollbackChangeCommit,
  saveBeforeSnapshot,
  syncMemoryTree,
  validateDream,
} from "./dream";
import { type PaseoApi, currentHandle } from "./handle";
import { type HomebotJson, mainProvider, readMarker, writeMarker } from "./home";
import { dateOf, facts } from "./memory-lines";
import { scanStructure, traceFacts, traceRefusal, traceWarnings } from "./structure";
import { FAILURES_TO_TURN_OFF, MAX_UNFINISHED_RETRIES, type Setting, due, failuresInARow, restructureDue, slotOf, weekSlotOf } from "./tidy-schedule";

const TICK_MS = 5 * 60_000;
/** A tidy-up still going after this long is stopped and recorded as failed. */
const RUN_LIMIT_MS = 10 * 60_000;
/** Its chats are read back this far the first time. */
const FIRST_LOOKBACK_MS = 24 * 60 * 60_000;
/** Tidy-ups running at once across bots. */
const CONCURRENCY = 2;
const MAX_RUNS = 30;
/** Weekly structure review runs kept, apart from the nightly ones so Tidy now runs never push them out. */
const MAX_REVIEW_RUNS = 10;
/** Max transient retries per night slot for concurrent live-memory edits before counting as a failure. */
const MAX_CONCURRENT_RETRIES = 2;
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
  unfinished?: boolean;
  changed?: boolean;
  changeId?: string;
  /** Set on weekly structure review runs; nightly tidy-up runs leave it out. */
  kind?: "restructure";
}
type Kind = "tidy-up" | "restructure";

/** Compact scheduler-only state stored at `<home>/.homebot/tidy.json` (v2). */
interface State {
  v: 2;
  /** Chats are read from here on: when the last tidy-up that applied started. */
  through?: number;
  /** Before any tidy-up applied: where the first one read its chats from, so a failure never moves it later. */
  firstFrom?: number;
  /** When a night found nothing new to tidy, so it waits for the next night. */
  checkedAt?: number;
  /** When this host first offered the tidy-up to the bot; no night before it is caught up. */
  offeredAt?: number;
  runs: Run[];
  /** ID of the newest substantive tidy-up change under `.homebot/changes/`. */
  lastChangeId?: string;
  /** The failure that turned it off, after too many in a row. */
  turnedOff?: string;
  /** Weekly structure review: when this host first offered it, and its newest substantive change. */
  structure?: { offeredAt?: number; lastChangeId?: string };
}

/** Tidy-ups and structure reviews in progress in this daemon, by bot (one at a time per bot). */
const active = new Map<string, Promise<void>>();
const activeKind = new Map<string, Kind>();

const tidyRuns = (s: State) => s.runs.filter((r) => r.kind !== "restructure");
const reviewRuns = (s: State) => s.runs.filter((r) => r.kind === "restructure");

// --- state, in <home>/.homebot/tidy.json (v2)

const stateFile = (home: string) => join(home, ".homebot", "tidy.json");

function writeState(home: string, state: State) {
  const keep = new Set([...state.runs.filter((r) => r.kind !== "restructure").slice(-MAX_RUNS), ...state.runs.filter((r) => r.kind === "restructure").slice(-MAX_REVIEW_RUNS)]);
  state.runs = state.runs.filter((r) => keep.has(r));
  mkdirSync(join(home, ".homebot"), { recursive: true });
  const file = stateFile(home);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

/** Reads v2 state, lazily and idempotently migrating v1 `tidy.json` + `.homebot/snapshots/` when encountered. */
export function readState(home: string): State {
  const file = stateFile(home);
  if (!existsSync(file)) return { v: 2, runs: [] };
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { v: 2, runs: [] };
  }
  if (!json || typeof json !== "object") return { v: 2, runs: [] };
  const raw = json as Record<string, unknown>;
  if (raw.v === 2) {
    return {
      v: 2,
      ...(typeof raw.through === "number" ? { through: raw.through } : {}),
      ...(typeof raw.firstFrom === "number" ? { firstFrom: raw.firstFrom } : {}),
      ...(typeof raw.checkedAt === "number" ? { checkedAt: raw.checkedAt } : {}),
      ...(typeof raw.offeredAt === "number" ? { offeredAt: raw.offeredAt } : {}),
      runs: Array.isArray(raw.runs) ? (raw.runs as Run[]) : [],
      ...(typeof raw.lastChangeId === "string" ? { lastChangeId: raw.lastChangeId } : {}),
      ...(typeof raw.turnedOff === "string" ? { turnedOff: raw.turnedOff } : {}),
      ...(raw.structure && typeof raw.structure === "object" ? { structure: raw.structure as State["structure"] } : {}),
    };
  }
  // Lazy v1 -> v2 migration: back up tidy.json once to tidy.v1.json, migrate changes, then commit v2.
  // Never swallow errors here so a failed migration cannot wipe v1 state on the next updateState().
  const backup = join(home, ".homebot", "tidy.v1.json");
  if (!existsSync(backup)) copyFileSync(file, backup);
  const history: LegacyV1Row[] = Array.isArray(raw.history) ? (raw.history as LegacyV1Row[]) : [];
  const last: LegacyV1Last | undefined = raw.last && typeof raw.last === "object" ? (raw.last as LegacyV1Last) : undefined;
  const lastChangeId = migrateLegacyHistory(home, history, last);
  const v2: State = {
    v: 2,
    ...(typeof raw.through === "number" ? { through: raw.through } : {}),
    ...(typeof raw.firstFrom === "number" ? { firstFrom: raw.firstFrom } : {}),
    ...(typeof raw.checkedAt === "number" ? { checkedAt: raw.checkedAt } : {}),
    ...(typeof raw.offeredAt === "number" ? { offeredAt: raw.offeredAt } : {}),
    runs: Array.isArray(raw.runs) ? (raw.runs as Run[]) : [],
    ...(lastChangeId ? { lastChangeId } : {}),
    ...(typeof raw.turnedOff === "string" ? { turnedOff: raw.turnedOff } : {}),
  };
  writeState(home, v2);
  return v2;
}

/** Read-modify-write; a run this daemon no longer has going (a restart, a reload) is closed as unfinished. */
function updateState(home: string, botId: string, fn: (s: State) => void) {
  const state = readState(home);
  if (!active.has(botId))
    for (const r of state.runs)
      if (r.endedAt === undefined) Object.assign(r, { endedAt: Date.now(), error: `The ${r.kind === "restructure" ? "structure review" : "tidy-up"} was cut off before it finished.` });
  fn(state);
  writeState(home, state);
  return state;
}

function settingOf(marker: HomebotJson): Setting {
  const t = marker.tidyUp;
  return { on: t?.on !== false, every: t?.every === "week" ? "week" : "night", ...(t?.since !== undefined ? { since: t.since } : {}) };
}

function reviewSettingOf(marker: HomebotJson) {
  const r = marker.restructure;
  return { on: r?.on !== false, ...(r?.since !== undefined ? { since: r.since } : {}) };
}

/** None of the bot's chats is running a turn: the tidy-up reads whole turns and writes alone. */
async function busy(paseo: PaseoApi, botId: string) {
  const { entries } = await paseo.agents.list({ page: { limit: 200 } });
  return entries.some(({ agent }) => botMetaOf(agent.metadata)?.botId === botId && (agent.status === "running" || agent.status === "initializing"));
}

// --- what it reads

type Entry = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>>["entries"][number];

const unesc = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** A Slack or Feishu frame's owner text, without its thread context. */
const CHANNEL_FRAME = /<channel source="(?:slack|feishu)"[^>]*>\n(?:<context[^>]*>[\s\S]*?<\/context>\n)?([\s\S]*?)\n<\/channel>/g;

/**
 * The owner's words in a user message, or null for one the owner did not type: homebot's retire flush, a
 * slash command. A Slack or Feishu frame (homebot-channels) gives only its body, never the thread's other messages.
 */
export function ownerText(text: string): string | null {
  const t = text.trim();
  if (!t || t === FLUSH_PROMPT || /^\/[a-z][\w-]*(\s|$)/i.test(t)) return null;
  if (!/<channel source="(?:slack|feishu)"/.test(t)) return t;
  const bodies = [...t.matchAll(CHANNEL_FRAME)].map((m) => unesc(m[1]!).trim()).filter(Boolean);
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

// --- the AutoDream run

class Failed extends Error {}
/** The harness ended the turn with an error, such as a usage limit: worth another try later. */
class Unfinished extends Failed {}

/**
 * The AutoDream run uses the main chat's provider, model and thinking option, with unattended file-editing
 * access scoped inside the isolated staging directory (`cwd`):
 * - Claude Code: `acceptEdits` + built-in file tools only (`Read,Edit,Write,Glob,Grep`, MCP blocked).
 * - Codex: `workspace-write` sandbox locked to `cwd`, `approval_policy: "never"`, `web_search: "disabled"`.
 * - Antigravity: `accept-edits` (file edits in workspace only; no unattended shell or desktop MCP).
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

/**
 * Runs the AutoDream background agent inside the isolated staging directory, in a background workspace of its own,
 * and archives both afterwards.
 * `followUp` checks its work while the agent still has its context: a prompt it returns is sent once, as a second turn.
 */
export async function runDreamAgent(paseo: PaseoApi, botId: string, home: string, stagingDir: string, prompt: string, followUp: () => string | null, review = false) {
  const label = review ? "structure review" : "tidy-up";
  const marker = readMarker(home);
  if (!marker) throw new Failed("homebot.json is missing or invalid.");
  const title = review ? "Structure review" : "Tidy-up";
  const notStarted = (error: unknown) => new Failed(`The ${label} could not start: ${error instanceof Error ? error.message : String(error)}`);
  let config, workspace;
  try {
    config = await dreamConfig(paseo, marker);
    // In the bot's own project: without a projectId, Paseo registers the staging folder as a project that outlives
    // the run. A bot workspace without a project falls back to that, rather than going without its tidy-up.
    const projectId = (await findBot(paseo, botId)).ws.projectId || undefined;
    workspace = await paseo.workspaces.create({ source: { kind: "directory", path: stagingDir, projectId }, title, background: true });
  } catch (error) {
    throw notStarted(error);
  }
  try {
    const agent = await workspace.agents
      .create({ config, title, background: true, labels: { [TIDY_LABEL]: botId }, metadata: { [TIDY_KEY]: botId } })
      .catch((error) => {
        throw notStarted(error);
      });
    try {
      const deadline = Date.now() + RUN_LIMIT_MS;
      const turn = async (text: string) => {
        const result = await agent.run(text, { timeoutMs: Math.max(1, deadline - Date.now()) });
        if (result.status === "timeout") throw new Failed(`The ${label} ran past its ${RUN_LIMIT_MS / 60_000} minutes.`);
        if (result.status !== "idle") throw new (result.status === "error" ? Unfinished : Failed)(`The ${label}'s turn did not finish${result.error ? `: ${result.error}` : "."}`);
        return result.lastMessage ?? "";
      };
      const reply = await turn(prompt);
      const more = followUp();
      return more ? (await turn(more)) || reply : reply;
    } finally {
      await agent.archive().catch((error) => console.error("[homebot] tidy-up archive failed:", String(error)));
    }
  } finally {
    const { error } = await workspace.archive().catch((error) => ({ error: String(error) }));
    if (error) console.error("[homebot] tidy-up workspace archive failed:", error);
  }
}

async function tidy(paseo: PaseoApi, botId: string, home: string, by: Run["by"], kind: Kind = "tidy-up") {
  const review = kind === "restructure";
  const label = review ? "structure review" : "tidy-up";
  const startedAt = Date.now();
  const state = readState(home);
  let chats: DreamChat[] = [];
  if (!review) {
    const from = state.through ?? state.firstFrom ?? startedAt - FIRST_LOOKBACK_MS;
    // Before any run applied, where reading starts is kept first, so a run that fails never moves it later.
    if (state.through === undefined && state.firstFrom === undefined) updateState(home, botId, (s) => (s.firstFrom = from));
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
  }
  const run: Run = { id: randomUUID(), by, startedAt, chats: chats.length, ...(review ? { kind: "restructure" as const } : {}) };
  updateState(home, botId, (s) => void s.runs.push(run));
  // A clock that stops while the host sleeps: a run that fails while it slept is missed, not failed.
  const awake = performance.now();
  const slept = () => Date.now() - startedAt - (performance.now() - awake) > 60_000;
  let outcome: Partial<Run>;
  let committed: ChangeRecord | null = null;
  let applied = false;
  let staging: Staging | undefined;
  const changeId = randomUUID();
  let backupSaved = false;
  try {
    staging = prepareStaging(home, botId, chats);
    // A structure review reads no chats: leave none in its staging folder.
    if (review) rmSync(staging.chatsDir, { recursive: true, force: true });
    // Save a pre-run backup snapshot before launching the agent so even a refused/aborted run is recoverable.
    saveBeforeSnapshot(home, changeId, staging.beforeFiles);
    backupSaved = true;
    const today = dateOf(startedAt);
    const report = scanStructure(staging.beforeFiles);
    const prompt = review ? restructurePrompt(home, staging, report, today) : dreamPrompt(home, staging, today, report.signals);
    const staged = staging;
    const reply = await runDreamAgent(paseo, botId, home, staged.dir, prompt, () => oversizePrompt(home, staged), review);
    const validated = validateDream(home, staging);
    if ("refused" in validated) throw new Failed(validated.refused);
    const { result } = validated;
    const note = extractNote(reply);
    // A structure review must only move facts: trace them, refuse a run that lost many, keep warnings for a few.
    const trace = review && result.changed ? traceFacts(staging.beforeFiles, result.candidate) : null;
    const refusal = trace && traceRefusal(trace);
    if (refusal) throw new Failed(refusal);
    const warnings = trace ? traceWarnings(trace, result.candidate) : undefined;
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
          ...(review ? { title: "structure review" } : {}),
        },
        staging.skippedPaths,
      );
      const afterHash = hashMemoryMap(result.candidate);
      const beforeArchiveFacts = facts(staging.beforeFiles.get("archive.md") ?? "").length;
      const afterArchiveFacts = facts(result.candidate.get("archive.md") ?? "").length;
      const counts = diffCounts(
        groupMemoryDiff(
          result.memoryDiff.added.map((l) => l.line),
          result.memoryDiff.removed.map((l) => l.line),
        ),
      );
      const now = Date.now();
      const record: ChangeRecord = {
        v: 2,
        id: changeId,
        at: now,
        by: kind,
        runId: run.id,
        ...(review ? {} : { chats: chats.length }),
        tookMs: now - startedAt,
        ...(note ? { note } : {}),
        files: result.files,
        afterHash,
        counts,
        moved: Math.max(0, afterArchiveFacts - beforeArchiveFacts),
        refreshed: result.refreshed,
        dropped: result.dropped,
        ...(trace?.moves.length ? { moves: trace.moves } : {}),
        ...(warnings ? { warnings } : {}),
      };
      // Write change metadata + after/ before mutating live memory/, rolling back metadata if sync fails.
      commitChangeRecord(home, record, staging.beforeFiles, result.candidate);
      try {
        syncMemoryTree(home, result.candidate, staging.beforeFiles);
      } catch (error) {
        rollbackChangeCommit(home, changeId);
        throw error;
      }
      committed = record;
    } else {
      removeChangeDir(home, changeId);
    }
    applied = true;
    outcome = { changed: result.changed, ...(committed ? { changeId: committed.id } : {}) };
  } catch (error) {
    if (!(error instanceof Failed)) console.error(`[homebot] ${label} ${botId} failed:`, error);
    const message = error instanceof Failed ? error.message : `The ${label} could not be applied.`;
    const slot = review ? weekSlotOf(startedAt) : slotOf(startedAt);
    const sameKind = review ? reviewRuns(state) : tidyRuns(state);
    const priorConcurrent = sameKind.filter((r) => r.startedAt >= slot && r.error === DREAM_FAILURES.concurrentChange).length;
    const isTransientConcurrent = message === DREAM_FAILURES.concurrentChange && priorConcurrent < MAX_CONCURRENT_RETRIES;
    const priorUnfinished = sameKind.filter((r) => r.startedAt >= slot && r.unfinished).length;
    const isUnfinished = error instanceof Unfinished && priorUnfinished < MAX_UNFINISHED_RETRIES;
    outcome = slept()
      ? { error: `The host slept during the ${label}; it tries again.`, asleep: true }
      : { error: message, ...(isUnfinished ? { asleep: true, unfinished: true } : isTransientConcurrent ? { asleep: true } : {}) };
  } finally {
    if (staging) cleanupStaging(staging.root);
  }
  const state2 = updateState(home, botId, (s) => {
    const r = s.runs.find((x) => x.id === run.id);
    if (r) Object.assign(r, { endedAt: Date.now(), ...outcome });
    if (!applied) return;
    if (review) {
      if (committed) s.structure = { ...s.structure, lastChangeId: committed.id };
      return;
    }
    // A tidy-up that applied moves the chats it read behind it.
    s.through = startedAt;
    delete s.firstFrom;
    if (committed) s.lastChangeId = committed.id;
  });
  pruneChanges(home);
  const backupNote = outcome.error && backupSaved ? ` (pre-run backup: .homebot/changes/${changeId}/before)` : "";
  const moved = committed?.moves?.length ? `, ${committed.moves.map((m) => `${m.from}→${m.to} ${m.lines}`).join(", ")}` : "";
  const warned = committed?.warnings ? `, warnings: ${committed.warnings.lost.length} lost / ${committed.warnings.unsourced.length} unsourced / ${committed.warnings.dangling.length} dangling` : "";
  console.log(
    `[homebot] ${label} ${botId}: ${outcome.error ? `${outcome.error}${backupNote}` : `${review ? "" : `${chats.length} chats, `}${committed ? `${committed.counts.added}+ ${committed.counts.merged}m ${committed.counts.updated}u ${committed.counts.removed}-, ${committed.files.length} files${moved}${warned}` : "no change"}`}`,
  );
  // Too many nightly failures in a row turn the tidy-up off; turning it on again starts a new streak.
  // A failed structure review just waits for next week.
  const marker = readMarker(home);
  if (!review && outcome.error && !outcome.asleep && marker && failuresInARow(tidyRuns(state2), settingOf(marker).since) >= FAILURES_TO_TURN_OFF) {
    writeMarker(home, { ...marker, tidyUp: { ...settingOf(marker), on: false } });
    updateState(home, botId, (s) => (s.turnedOff = outcome.error));
  }
}

function start(paseo: PaseoApi, botId: string, home: string, by: Run["by"], kind: Kind = "tidy-up") {
  // Held from before anything is awaited until the run ends, so no two runs (nightly, weekly, now) overlap.
  active.set(botId, Promise.resolve());
  activeKind.set(botId, kind);
  const job = tidy(paseo, botId, home, by, kind)
    .catch((error) => console.error(`[homebot] ${kind === "restructure" ? "structure review" : "tidy-up"} failed:`, String(error)))
    .finally(() => {
      active.delete(botId);
      activeKind.delete(botId);
    });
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
      // Offered from the first time this host sees the bot: its first run is the next night's (next Sunday's).
      if (state.offeredAt === undefined) state = updateState(hb.home, hb.botId, (s) => (s.offeredAt = now));
      if (state.structure?.offeredAt === undefined) state = updateState(hb.home, hb.botId, (s) => (s.structure = { ...s.structure, offeredAt: now }));
      if (active.has(hb.botId) || active.size >= CONCURRENCY) continue;
      // The night's tidy-up goes first; the weekly review waits for a tick with no tidy-up due.
      const kind: Kind | null = due({ ...state, runs: tidyRuns(state) }, settingOf(marker), hb.botId, now)
        ? "tidy-up"
        : restructureDue(reviewRuns(state), reviewSettingOf(marker), state.structure?.offeredAt, hb.botId, now)
          ? "restructure"
          : null;
      // Re-checked after the await: Tidy now or Review now may have started one meanwhile.
      if (!kind || (await busy(paseo, hb.botId)) || active.has(hb.botId) || active.size >= CONCURRENCY) continue;
      void start(paseo, hb.botId, hb.home, "night", kind);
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

function summaryFromRecord(rec: ChangeRecord): TidySummary {
  return {
    at: rec.at,
    tookMs: rec.tookMs ?? 0,
    chats: rec.chats ?? 0,
    changeId: rec.id,
    ...(rec.note ? { note: rec.note } : {}),
    files: rec.files,
    counts: rec.counts,
    moved: rec.moved,
    refreshed: rec.refreshed,
    dropped: rec.dropped,
    ...(rec.moves?.length ? { moves: rec.moves } : {}),
    ...(rec.warnings ? { warnings: rec.warnings } : {}),
  };
}

/** Current structure signals; a scan that races a sync just shows none until the next poll. */
function signalsOf(home: string) {
  try {
    return scanStructure(readMemoryTree(join(home, "memory"))).signals;
  } catch {
    return [];
  }
}

const lastRunOf = (runs: Run[]) => {
  const run = runs.findLast((r) => r.endedAt !== undefined);
  return run ? { at: run.endedAt!, by: run.by, chats: run.chats ?? 0, changed: !!run.changed, error: run.error ?? null } : null;
};

/** Lightweight status payload for polling: reads tidy.json + change headers only (no directory hashing, no diff lines). */
export function tidyStatus(botId: string, home: string): TidyStatus {
  const marker = readMarker(home);
  const setting = marker ? settingOf(marker) : { on: false, every: "night" as const };
  const state = readState(home);
  const changes = listChanges(home);
  const lastRec = (state.lastChangeId ? readChangeRecord(home, state.lastChangeId) : null) ?? changes.find((c) => c.by === "tidy-up") ?? null;
  const lastReview = (state.structure?.lastChangeId ? readChangeRecord(home, state.structure.lastChangeId) : null) ?? changes.find((c) => c.by === "restructure") ?? null;
  return {
    on: setting.on,
    every: setting.every,
    running: active.has(botId),
    runningKind: activeKind.get(botId) ?? null,
    turnedOff: !setting.on && state.turnedOff ? state.turnedOff : null,
    last: lastRec ? summaryFromRecord(lastRec) : null,
    lastRun: lastRunOf(tidyRuns(state)),
    changeCount: changes.length,
    structure: {
      on: marker ? reviewSettingOf(marker).on : false,
      last: lastReview ? summaryFromRecord(lastReview) : null,
      lastRun: lastRunOf(reviewRuns(state)),
      signals: signalsOf(home),
    },
  };
}

/** On-demand history list with exact MEMORY.md diffs computed from `.homebot/changes/<id>/` (never polled). */
export function tidyHistory(_botId: string, home: string): { rows: TidyHistoryRow[] } {
  readState(home); // ensures lazy v1 -> v2 migration has run
  const changes = listChanges(home);
  const latest = changes[0];
  const liveHash = hashMemoryTree(join(home, "memory"));
  const rows: TidyHistoryRow[] = changes.map((rec) => {
    const restorable = hasBeforeSnapshot(home, rec.id);
    const atSnapshot = restorable && latest?.by === "restore" && latest.of === rec.id && latest.afterHash === liveHash;
    const overwritesNewer = restorable && (rec.id !== latest?.id || !rec.afterHash || rec.afterHash !== liveHash);
    const { added, removed } = changeMemoryLines(home, rec);
    return {
      id: rec.id,
      at: rec.at,
      by: rec.by,
      ...(rec.of ? { of: rec.of } : {}),
      ...(rec.note ? { note: rec.note } : {}),
      files: rec.files,
      counts: rec.counts,
      added,
      removed,
      restorable,
      ...(atSnapshot ? { atSnapshot: true } : {}),
      ...(overwritesNewer ? { overwritesNewer: true } : {}),
      ...(rec.moves?.length ? { moves: rec.moves } : {}),
      ...(rec.warnings ? { warnings: rec.warnings } : {}),
    };
  });
  return { rows };
}

export async function tidyNow(paseo: PaseoApi, botId: string, home: string) {
  if (active.has(botId)) throw new Error("A tidy-up or structure review is already running.");
  if (await busy(paseo, botId)) throw new Error("A chat of this bot is working; try again when it is idle.");
  if (active.has(botId)) throw new Error("A tidy-up or structure review is already running.");
  void start(paseo, botId, home, "now");
  return { accepted: true as const };
}

/** Starts a structure review now (the weekly one still runs on Sunday). */
export async function tidyRestructure(paseo: PaseoApi, botId: string, home: string) {
  if (active.has(botId)) throw new Error("A tidy-up or structure review is already running.");
  if (await busy(paseo, botId)) throw new Error("A chat of this bot is working; try again when it is idle.");
  if (active.has(botId)) throw new Error("A tidy-up or structure review is already running.");
  void start(paseo, botId, home, "now", "restructure");
  return { accepted: true as const };
}

/**
 * Full-directory Time Machine Restore: restores `<home>/memory/` from `.homebot/changes/<rowId>/before/`
 * while preserving and appending to `memory/tidy-log.md`, and saves the pre-restore live state as a new
 * reversible change directory.
 */
export async function tidyUndo(paseo: PaseoApi, botId: string, home: string, rowId: string) {
  if (active.has(botId)) throw new Error("A tidy-up is running; restore when it is done.");
  if (await busy(paseo, botId)) throw new Error("A chat of this bot is working; try again when it is idle.");
  if (active.has(botId)) throw new Error("A tidy-up is running; restore when it is done.");
  readState(home); // ensures lazy v1 -> v2 migration has run
  const target = readChangeRecord(home, rowId);
  if (!target) throw new Error("That change is no longer in the history.");
  if (!hasBeforeSnapshot(home, rowId)) throw new Error("This change has no snapshot on disk and cannot be restored.");

  const latest = listChanges(home)[0];
  const liveHash = hashMemoryTree(join(home, "memory"));
  if (latest?.by === "restore" && latest.of === rowId && latest.afterHash === liveHash) {
    throw new Error("Already restored to this snapshot.");
  }

  restoreChange(home, rowId, randomUUID(), dateOf(Date.now()));
  pruneChanges(home);
  return { ok: true as const };
}

/** The panel's switch and cadence; turning it on starts a new failure streak and catches up no earlier night. */
export function setTidy(botId: string, home: string, patch: { on?: boolean; every?: "night" | "week"; restructure?: boolean }) {
  const marker = readMarker(home);
  if (!marker) throw new Error("homebot.json is missing or invalid.");
  let next: HomebotJson = marker;
  if (patch.on !== undefined || patch.every !== undefined) {
    const current = settingOf(marker);
    const on = patch.on ?? current.on;
    const since = on && !current.on ? Date.now() : current.since;
    next = { ...next, tidyUp: { on, every: patch.every ?? current.every, ...(since !== undefined ? { since } : {}) } };
  }
  if (patch.restructure !== undefined) {
    const current = reviewSettingOf(marker);
    const on = patch.restructure;
    const since = on && !current.on ? Date.now() : current.since;
    next = { ...next, restructure: { on, ...(since !== undefined ? { since } : {}) } };
  }
  writeMarker(home, next);
  if (patch.on) updateState(home, botId, (s) => void delete s.turnedOff);
  return { ok: true as const };
}

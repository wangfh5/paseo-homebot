// When a bot's nightly tidy-up is due, ported from Orca (bot-memory-tidy-up.ts tidyUpDue / tidyUpOwed,
// bot-background-run-history.ts slotTaken, bot-look-around-failures.ts). Pure, so `node --test` loads it.
import { createHash } from "node:crypto";

/** A night's tidy-ups run from 3 AM; until 8 AM is "tonight". */
export const HOURS = { from: 3, until: 8 };
/** Each bot's nightly start lands at its own fixed point this far into the night. */
const SPREAD_MS = 60 * 60_000;
/** After a run the host's sleep cut short, the night is tried again no sooner than this. */
const ASLEEP_RETRY_MS = 15 * 60_000;
/** After a run whose turn the harness cut short (a usage limit, an outage), the wait is longer. */
const UNFINISHED_RETRY_MS = 60 * 60_000;
/** Hourly retries per night or review: enough to outlast a 5-hour usage limit. */
export const MAX_UNFINISHED_RETRIES = 5;
/** Failed runs in a row (since it was last turned on) that turn the tidy-up off. */
export const FAILURES_TO_TURN_OFF = 10;
const DAY_MS = 24 * 60 * 60_000;

export interface ScheduleRun {
  startedAt: number;
  endedAt?: number;
  error?: string;
  /** Failed while the host slept: neither a failure nor a success, and the night is tried again. */
  asleep?: boolean;
  /** Set with `asleep` when the harness ended the turn with an error: tried again an hour later. */
  unfinished?: boolean;
}
export interface Schedule {
  /** Chats are read from here on: when the last tidy-up that applied started. */
  through?: number;
  /** When a night found nothing new to tidy. */
  checkedAt?: number;
  /** When this host first offered the tidy-up to the bot; no night before it is caught up. */
  offeredAt?: number;
  runs: ScheduleRun[];
}
export interface Setting {
  on: boolean;
  every: "night" | "week";
  /** When it was last turned on. */
  since?: number;
}

/** The last night's start at or before `now`: today's 3 AM, or yesterday's before it. */
export function slotOf(now: number) {
  const d = new Date(now);
  d.setHours(HOURS.from, 0, 0, 0);
  if (d.getTime() > now) {
    d.setDate(d.getDate() - 1);
    d.setHours(HOURS.from, 0, 0, 0);
  }
  return d.getTime();
}

/** The bot's fixed start within the night, from its id: the same every night and on every host. */
export const offsetOf = (botId: string) => createHash("sha256").update(botId).digest().readUInt32BE(0) % SPREAD_MS;

/** Whether the night already had its run. A run to be tried again (`asleep`) never uses it up. */
export function slotTaken(runs: ScheduleRun[], slot: number, now: number) {
  const since = runs.filter((r) => r.startedAt >= slot);
  if (since.some((r) => !r.asleep)) return true;
  const cut = since.at(-1);
  return cut !== undefined && now - (cut.endedAt ?? cut.startedAt) < (cut.unfinished ? UNFINISHED_RETRY_MS : ASLEEP_RETRY_MS);
}

/**
 * Due from the bot's start in the night until the next night, unless this night already ran or found
 * nothing new; once a week, also unless one applied in the six nights before. A host asleep through the night
 * catches up on its first awake tick, for a night the tidy-up was on for. Offered during tonight: the first run
 * is the next night's.
 */
export function due(state: Schedule, setting: Setting, botId: string, now: number) {
  const from = slotOf(now);
  if (!setting.on || (state.offeredAt ?? 0) > from) return false;
  const until = new Date(from).setHours(HOURS.until, 0, 0, 0);
  const tonight = now < until;
  const onSince = Math.max(setting.since ?? 0, state.offeredAt ?? 0);
  if ((tonight && now < from + offsetOf(botId)) || slotTaken(state.runs, from, now) || (state.checkedAt ?? 0) >= from || (!tonight && onSince > from)) return false;
  return setting.every === "night" || (state.through ?? 0) < from - 6 * DAY_MS;
}

/** Ended runs since it was last turned on that failed, back to the last success; sleep-cut runs don't count. */
export function failuresInARow(runs: ScheduleRun[], since = 0) {
  let failed = 0;
  for (const r of runs.filter((x) => x.startedAt >= since).reverse()) {
    if (r.endedAt === undefined || r.asleep) continue;
    if (r.error === undefined) break;
    failed++;
  }
  return failed;
}

/** The weekly structure review: Sundays from 5 AM, after the night's tidy-ups. */
export const RESTRUCTURE_AT = { day: 0, hour: 5 };

/** The last weekly review start at or before `now`: this Sunday's 5 AM, or the one a week before. */
export function weekSlotOf(now: number) {
  const d = new Date(now);
  d.setHours(RESTRUCTURE_AT.hour, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() - RESTRUCTURE_AT.day + 7) % 7));
  d.setHours(RESTRUCTURE_AT.hour, 0, 0, 0);
  if (d.getTime() > now) {
    d.setDate(d.getDate() - 7);
    d.setHours(RESTRUCTURE_AT.hour, 0, 0, 0);
  }
  return d.getTime();
}

/**
 * Due from the bot's fixed point after Sunday 5 AM until the next Sunday, unless this week already had its run
 * (a sleep-cut run never uses it up). A week the review was offered or turned on in starts next Sunday, and a
 * host asleep on Sunday catches up on its first awake tick that week.
 */
export function restructureDue(runs: ScheduleRun[], setting: { on: boolean; since?: number }, offeredAt: number | undefined, botId: string, now: number) {
  if (!setting.on || offeredAt === undefined) return false;
  const from = weekSlotOf(now);
  if (offeredAt > from || (setting.since ?? 0) > from || now < from + offsetOf(botId)) return false;
  return !slotTaken(runs, from, now);
}

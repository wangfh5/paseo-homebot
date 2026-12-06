// When a bot's nightly tidy-up is due. Pure, so `node --test` loads it.
import { createHash } from "node:crypto";

/** Nights run from 3 AM; each bot starts at its own fixed point in the first hour. Until 8 AM is "tonight". */
const HOURS = { from: 3, until: 8 };
const SPREAD_MS = 60 * 60_000;
const RETRY_MS = 30 * 60_000;
const TRIES_A_NIGHT = 3;

interface Schedule {
  /** When a night found nothing new to tidy. */
  checkedAt?: number;
  /** When this host first saw the bot. */
  offeredAt?: number;
  runs: { startedAt: number; endedAt?: number; error?: string }[];
}

/** The last night's start at or before `now`: today's 3 AM, or yesterday's before it. */
export function slotOf(now: number) {
  const d = new Date(now);
  d.setHours(HOURS.from, 0, 0, 0);
  if (d.getTime() > now) d.setDate(d.getDate() - 1);
  return d.getTime();
}

/** The bot's fixed start within the night, from its id: the same every night and on every host. */
export const offsetOf = (botId: string) => createHash("sha256").update(botId).digest().readUInt32BE(0) % SPREAD_MS;

/**
 * Due from the bot's start in the night until the next night, unless this night already ran (or is running),
 * found nothing new, or failed three times; a failure is retried after 30 minutes. A host asleep through the
 * night catches up on its first awake tick. A night that began before the bot was first seen here, or before
 * the tidy-up was last turned on, is not caught up.
 */
export function due(state: Schedule, setting: { on: boolean; since?: number }, botId: string, now: number) {
  if (!setting.on) return false;
  const slot = slotOf(now);
  const until = new Date(slot).setHours(HOURS.until, 0, 0, 0);
  if (now < until && now < slot + offsetOf(botId)) return false;
  if (Math.max(setting.since ?? 0, state.offeredAt ?? 0) > slot || (state.checkedAt ?? 0) >= slot) return false;
  const runs = state.runs.filter((r) => r.startedAt >= slot);
  if (runs.some((r) => !r.error) || runs.length >= TRIES_A_NIGHT) return false;
  return now - (runs.at(-1)?.endedAt ?? 0) >= RETRY_MS;
}

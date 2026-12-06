// node --test test/tidy-schedule.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";
import { due, offsetOf, slotOf } from "../server/tidy-schedule.ts";

const BOT = "b_00000000-0000-0000-0000-000000000000";
const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime();
const on = { on: true };
const seen = { offeredAt: at(1, 12), runs: [] };

test("the night starts at 3 AM plus the bot's offset", () => {
  assert.equal(slotOf(at(7, 2)), at(6, 3));
  assert.equal(slotOf(at(7, 3)), at(7, 3));
  const start = at(7, 3) + offsetOf(BOT);
  assert.equal(due(seen, on, BOT, start - 1), false);
  assert.equal(due(seen, on, BOT, start), true);
});

test("a host asleep through the night catches up when it wakes, until the next night", () => {
  assert.equal(due(seen, on, BOT, at(7, 14)), true);
  assert.equal(due(seen, on, BOT, at(8, 2, 59)), true);
});

test("once a night: after a run, after a check that found nothing, or while one runs", () => {
  assert.equal(due({ ...seen, runs: [{ startedAt: at(7, 3, 30), endedAt: at(7, 3, 31) }] }, on, BOT, at(7, 9)), false);
  assert.equal(due({ ...seen, runs: [{ startedAt: at(7, 3, 30) }] }, on, BOT, at(7, 9)), false);
  assert.equal(due({ ...seen, checkedAt: at(7, 3, 30) }, on, BOT, at(7, 9)), false);
  // Yesterday's run does not count for tonight.
  assert.equal(due({ ...seen, runs: [{ startedAt: at(6, 3, 30), endedAt: at(6, 3, 31) }] }, on, BOT, at(7, 9)), true);
});

test("a failure is retried after 30 minutes, at most three tries a night", () => {
  const fail = (m: number) => ({ startedAt: at(7, 4, m), endedAt: at(7, 4, m + 1), error: "x" });
  assert.equal(due({ ...seen, runs: [fail(0)] }, on, BOT, at(7, 4, 20)), false);
  assert.equal(due({ ...seen, runs: [fail(0)] }, on, BOT, at(7, 4, 40)), true);
  assert.equal(due({ ...seen, runs: [fail(0), fail(2), fail(4)] }, on, BOT, at(7, 9)), false);
});

test("off, newly seen, or turned on after the night began: wait for the next night", () => {
  assert.equal(due(seen, { on: false }, BOT, at(7, 9)), false);
  assert.equal(due({ runs: [], offeredAt: at(7, 10) }, on, BOT, at(7, 11)), false);
  assert.equal(due({ runs: [], offeredAt: at(7, 10) }, on, BOT, at(8, 9)), true);
  assert.equal(due(seen, { on: true, since: at(7, 10) }, BOT, at(7, 11)), false);
});

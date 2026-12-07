// node --test test/tidy-schedule.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";
import { due, failuresInARow, offsetOf, slotOf } from "../server/tidy-schedule.ts";

const BOT = "b_00000000-0000-0000-0000-000000000000";
const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime();
const night = { on: true, every: "night" as const };
const seen = { offeredAt: at(1, 12), runs: [] };

test("the night starts at 3 AM plus the bot's offset", () => {
  assert.equal(slotOf(at(7, 2)), at(6, 3));
  assert.equal(slotOf(at(7, 3)), at(7, 3));
  const start = at(7, 3) + offsetOf(BOT);
  assert.equal(due(seen, night, BOT, start - 1), false);
  assert.equal(due(seen, night, BOT, start), true);
});

test("a host asleep through the night catches up when it wakes, until the next night", () => {
  assert.equal(due(seen, night, BOT, at(7, 14)), true);
  assert.equal(due(seen, night, BOT, at(8, 2, 59)), true);
});

test("once a night: any run, failed or not, or a check that found nothing", () => {
  assert.equal(due({ ...seen, runs: [{ startedAt: at(7, 3, 30), endedAt: at(7, 3, 31) }] }, night, BOT, at(7, 9)), false);
  assert.equal(due({ ...seen, runs: [{ startedAt: at(7, 3, 30), endedAt: at(7, 3, 31), error: "x" }] }, night, BOT, at(7, 9)), false);
  assert.equal(due({ ...seen, runs: [{ startedAt: at(7, 3, 30) }] }, night, BOT, at(7, 9)), false);
  assert.equal(due({ ...seen, checkedAt: at(7, 3, 30) }, night, BOT, at(7, 9)), false);
  assert.equal(due({ ...seen, runs: [{ startedAt: at(6, 3, 30), endedAt: at(6, 3, 31) }] }, night, BOT, at(7, 9)), true);
});

test("a run the host's sleep cut short is tried again after 15 minutes", () => {
  const cut = { startedAt: at(7, 4), endedAt: at(7, 6), error: "x", asleep: true };
  assert.equal(due({ ...seen, runs: [cut] }, night, BOT, at(7, 6, 10)), false);
  assert.equal(due({ ...seen, runs: [cut] }, night, BOT, at(7, 6, 20)), true);
});

test("once a week: not while one applied in the six nights before", () => {
  const week = { on: true, every: "week" as const };
  assert.equal(due({ ...seen, through: at(3, 4) }, week, BOT, at(7, 9)), false);
  assert.equal(due({ ...seen, through: at(0, 4) }, week, BOT, at(7, 9)), true);
});

test("off, offered tonight, or turned on after the night: wait for the next night", () => {
  assert.equal(due(seen, { ...night, on: false }, BOT, at(7, 9)), false);
  assert.equal(due({ runs: [], offeredAt: at(7, 3, 10) }, night, BOT, at(7, 5)), false);
  assert.equal(due({ runs: [], offeredAt: at(7, 10) }, night, BOT, at(8, 9)), true);
  assert.equal(due(seen, { ...night, since: at(7, 10) }, BOT, at(7, 11)), false);
});

test("the failure streak counts back to the last success, skipping sleep-cut runs and runs before it was turned on", () => {
  const ok = { startedAt: 1, endedAt: 2 };
  const fail = (t: number) => ({ startedAt: t, endedAt: t + 1, error: "x" });
  assert.equal(failuresInARow([fail(0), ok, fail(3), { ...fail(5), asleep: true }, fail(7)]), 2);
  assert.equal(failuresInARow([fail(3), fail(7)], 5), 1);
});

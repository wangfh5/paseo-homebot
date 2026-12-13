// node --test test/schedule-edit.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";
import { draftOf, planScheduleSave } from "../shared/schedule-edit.ts";

const stored = { provider: "claude", model: "claude-opus-5-5", modeId: "auto", thinkingOptionId: null };
const followed = { follow: true, stored };
const custom = { follow: false, stored };

test("an untouched sheet saves nothing", () => {
  assert.deepEqual(planScheduleSave(followed, true, draftOf(stored)), { kind: "none" });
  assert.deepEqual(planScheduleSave(custom, false, draftOf(stored)), { kind: "none" });
});

test("turning Follow on writes the target only on Save; turning it off alone writes nothing to Paseo", () => {
  assert.deepEqual(planScheduleSave(custom, true, draftOf(stored)), { kind: "follow" });
  assert.deepEqual(planScheduleSave(followed, false, draftOf(stored)), { kind: "unfollow" });
});

test("a picker edit saves that harness, and undoing it saves nothing", () => {
  const bypass = { ...draftOf(stored), modeId: "bypassPermissions" };
  assert.deepEqual(planScheduleSave(custom, false, bypass), { kind: "harness", draft: bypass });
  assert.deepEqual(planScheduleSave(followed, false, bypass), { kind: "harness", draft: bypass });
  // Unset thinking stays unset: an unchanged draft is not a change.
  assert.deepEqual(planScheduleSave(custom, false, { ...bypass, modeId: "auto" }), { kind: "none" });
});

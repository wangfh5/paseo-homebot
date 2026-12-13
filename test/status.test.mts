// node --test test/status.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";

const { badgeBucket, waitingRingSvg } = await import("../client/status.ts");

test("badge follows Paseo's order: needs input, failed, running, waiting, then unread", () => {
  assert.equal(badgeBucket(["waiting", "running", "failed", "needs_input"], true), "needs_input");
  assert.equal(badgeBucket(["waiting", "running", "failed"], true), "failed");
  assert.equal(badgeBucket(["done", "waiting", "running"], true), "running");
  assert.equal(badgeBucket(["done", "waiting"], true), "waiting");
  assert.equal(badgeBucket(["done"], true), "attention");
  assert.equal(badgeBucket(["attention", "done"], false), "done");
  assert.equal(badgeBucket([], false), "done");
});

test("waiting ring is an inline SVG Paseo accepts, in the given colour", () => {
  const svg = waitingRingSvg("#268ae0");
  assert.equal(findSvgIconProblem(svg), null);
  assert.match(svg, /stroke="#268ae0"/);
  assert.match(svg, /stroke-dasharray="1\.66\d* 1\.66\d*"/);
});

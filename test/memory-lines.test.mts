// node --test test/memory-lines.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, changeFor, checkDraft, diff, fileLines, parseDraft, withLines } from "../server/memory-lines.ts";

const MEMORY = `# Memory

One line per fact, newest first. Longer notes go in memory/<topic>.md.
- 2026-12-05 Owner prefers short replies.
- 2026-12-04 The weekly report goes out on Mondays. · from: another agent
- 2026-12-03 Release steps: build, tag, push.
- 2026-12-02 Release lesson: run the tests before tagging.
- [Paseo hosts](paseo-hosts.md) — Mac mini and Ubuntu
`;

const draft = (index: string, extra = "") => parseDraft(`Here you go.\nBEGIN MEMORY.md\n${index}END MEMORY.md\n${extra}`)!;

test("a draft adds, replaces and files; the archive gets what MEMORY.md lost", () => {
  const index = `# Memory

One line per fact, newest first. Longer notes go in memory/<topic>.md.
- 2026-12-07 The weekly report goes out on Fridays now.
- 2026-12-05 Owner prefers short replies.
- 2026-12-07 Release steps and lessons: memory/release.md
- [Paseo hosts](paseo-hosts.md) — Mac mini and Ubuntu
`;
  const extra = `BEGIN memory/release.md
# Release
- 2026-12-03 Release steps: build, tag, push.
- 2026-12-02 Release lesson: run the tests before tagging.
END memory/release.md
BEGIN REPLACED
- 2026-12-04 The weekly report goes out on Mondays. · from: another agent
END REPLACED`;
  const checked = checkDraft(MEMORY, draft(index, extra));
  assert.ok("plan" in checked, JSON.stringify(checked));
  const change = changeFor(checked.plan, MEMORY);
  assert.ok(!("refused" in change));
  assert.equal(apply(MEMORY, change), index);
  const files = fileLines(checked.plan, change.removed, "2026-12-07");
  assert.deepEqual(files.get("release"), ["# Release", "- 2026-12-03 Release steps: build, tag, push.", "- 2026-12-02 Release lesson: run the tests before tagging."]);
  assert.deepEqual(files.get("archive"), ["- 2026-12-04 ~~The weekly report goes out on Mondays.~~ · replaced 2026-12-07"]);
  assert.equal(withLines("release", null, files.get("release")!), `${files.get("release")!.join("\n")}\n`);
  assert.equal(withLines("release", `${files.get("release")!.join("\n")}\n`, files.get("release")!), null);
});

test("lines without a date are never taken out; a draft without MEMORY.md is no draft", () => {
  const index = MEMORY.replace("- [Paseo hosts](paseo-hosts.md) — Mac mini and Ubuntu\n", "");
  const checked = checkDraft(MEMORY, draft(index));
  assert.ok("plan" in checked);
  assert.equal(checked.plan.change.removed.length, 0);
  assert.equal(parseDraft("no blocks here"), null);
});

test("replacing several facts in a small memory is fine; calling lines replaced without new ones is not", () => {
  const before = "- 2026-12-01 Report on Mondays.\n- 2026-11-30 Editor is Vim.\n- 2026-11-29 Lives in Kyoto.\n";
  const index = "- 2026-12-07 Report on Fridays.\n- 2026-12-07 Lives in Osaka.\n- 2026-11-30 Editor is Vim.\n";
  const replaced = "BEGIN REPLACED\n- 2026-12-01 Report on Mondays.\n- 2026-11-29 Lives in Kyoto.\nEND REPLACED";
  assert.ok("plan" in checkDraft(before, draft(index, replaced)));
  const all = "BEGIN REPLACED\n- 2026-12-01 Report on Mondays.\n- 2026-11-30 Editor is Vim.\n- 2026-11-29 Lives in Kyoto.\nEND REPLACED";
  assert.match((checkDraft(before, draft("- 2026-12-07 Something new.\n", all)) as { refused: string }).refused, /replaced more/);
});

test("refusals: too many out, too many in, bad topic, filing a new line, non-list lines", () => {
  const facts = Array.from({ length: 10 }, (_, i) => `- 2026-11-${String(10 + i)} Fact ${i}.`);
  const before = `${facts.join("\n")}\n`;
  assert.match((checkDraft(before, draft(`${facts.slice(0, 7).join("\n")}\n`)) as { refused: string }).refused, /too many/);
  const many = Array.from({ length: 7 }, (_, i) => `- 2026-12-07 New ${i}.`);
  assert.match((checkDraft(before, draft(`${[...many, ...facts].join("\n")}\n`)) as { refused: string }).refused, /too many/);
  assert.match((checkDraft(before, draft(before, "BEGIN memory/archive.md\nx\nEND memory/archive.md")) as { refused: string }).refused, /topic/);
  assert.match((checkDraft(before, draft(before, "BEGIN memory/t.md\n- 2026-12-07 Not in MEMORY.md.\nEND memory/t.md")) as { refused: string }).refused, /does not have/);
  assert.match((checkDraft(before, draft(`Plain prose line.\n${before}`)) as { refused: string }).refused, /list line/);
});

test("secret-looking new lines are left out", () => {
  const index = MEMORY.replace("- 2026-12-05", "- 2026-12-07 The API token is sk-abcdefghijklmnopqrstuvwxyz123456.\n- 2026-12-05");
  const checked = checkDraft(MEMORY, draft(index));
  assert.ok("plan" in checked);
  assert.equal(checked.plan.dropped, 1);
  assert.equal(checked.plan.change.added.length, 0);
});

test("a line the draft takes out that changed since the run read it refuses the write", () => {
  const index = MEMORY.replace("- 2026-12-02 Release lesson: run the tests before tagging.\n", "");
  const checked = checkDraft(MEMORY, draft(index));
  assert.ok("plan" in checked);
  const live = MEMORY.replace("run the tests before tagging", "run all tests before tagging");
  assert.ok("refused" in changeFor(checked.plan, live));
  // A chat's new line elsewhere is fine and stays.
  const grown = MEMORY.replace("- 2026-12-05", "- 2026-12-07 Fresh fact from a chat.\n- 2026-12-05");
  const change = changeFor(checked.plan, grown);
  assert.ok(!("refused" in change));
  assert.match(apply(grown, change), /Fresh fact from a chat/);
});

test("Undo puts back what a tidy-up took and takes out what it added, leaving later edits", () => {
  const index = `${MEMORY.replace("- 2026-12-02 Release lesson: run the tests before tagging.\n", "").replace("- 2026-12-05", "- 2026-12-07 Owner moved to Tokyo.\n- 2026-12-05")}`;
  const change = diff(MEMORY, index);
  const after = apply(MEMORY, change);
  assert.equal(after, index);
  const undo = { added: change.removed, removed: change.added };
  assert.equal(apply(after, undo, true), MEMORY);
  // The owner edited the tidy-up's new line since: Undo keeps their edit.
  const edited = after.replace("Owner moved to Tokyo.", "Owner moved to Osaka.");
  const undone = apply(edited, undo, true);
  assert.match(undone, /Owner moved to Osaka/);
  assert.match(undone, /Release lesson/);
  // The removed line is back already: not added twice.
  assert.equal(apply(MEMORY, undo, true).match(/Release lesson/g)!.length, 1);
});

// node --test test/memory-lines.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";
import { INDEX_BYTE_CAP, INDEX_LINE_CAP, INTRO, apply, changeFor, checkDraft, diff, facts, fileLines, indexHead, parseDraft, summaryOf, undoChange, withLines } from "../server/memory-lines.ts";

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

test("Orca's cap: replacing 2 of 3 facts is more than a fifth; repeated facts are merged into the draft's line", () => {
  const before = "- 2026-12-01 Report on Mondays.\n- 2026-11-30 Editor is Vim.\n- 2026-11-29 Lives in Kyoto.\n";
  const index = "- 2026-12-07 Report on Fridays.\n- 2026-12-07 Lives in Osaka.\n- 2026-11-30 Editor is Vim.\n";
  const replaced = "BEGIN REPLACED\n- 2026-12-01 Report on Mondays.\n- 2026-11-29 Lives in Kyoto.\nEND REPLACED";
  assert.match((checkDraft(before, draft(index, replaced)) as { refused: string }).refused, /too many/);
  const twice = "- 2026-12-02 Editor is Vim.\n- 2026-12-01 Report on Mondays.\n- 2026-11-30 Editor is Vim.\n";
  const checked = checkDraft(twice, draft("- 2026-11-30 Editor is Vim.\n- 2026-12-01 Report on Mondays.\n"));
  assert.ok("plan" in checked);
  const change = changeFor(checked.plan, twice);
  assert.ok(!("refused" in change));
  assert.equal(apply(twice, change).match(/Editor is Vim/g)!.length, 1);
});

test("refusals: too many out, too many in, bad topic, filing a new line", () => {
  const facts = Array.from({ length: 10 }, (_, i) => `- 2026-11-${String(10 + i)} Fact ${i}.`);
  const before = `${facts.join("\n")}\n`;
  assert.match((checkDraft(before, draft(`${facts.slice(0, 7).join("\n")}\n`)) as { refused: string }).refused, /too many/);
  const many = Array.from({ length: 7 }, (_, i) => `- 2026-12-07 New ${i}.`);
  assert.match((checkDraft(before, draft(`${[...many, ...facts].join("\n")}\n`)) as { refused: string }).refused, /too many/);
  assert.match((checkDraft(before, draft(before, "BEGIN memory/archive.md\nx\nEND memory/archive.md")) as { refused: string }).refused, /topic/);
  assert.match((checkDraft(before, draft(before, "BEGIN memory/t.md\n- 2026-12-07 Not in MEMORY.md.\nEND memory/t.md")) as { refused: string }).refused, /doesn't have/);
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

test("Undo (Orca's): takes out the lines still as written and puts back what it took; an edit since keeps the old words out", () => {
  const index = MEMORY.replace("- 2026-12-02 Release lesson: run the tests before tagging.\n", "").replace("- 2026-12-05", "- 2026-12-07 Owner moved to Tokyo.\n- 2026-12-05");
  const change = diff(MEMORY, index);
  const after = apply(MEMORY, change);
  assert.equal(after, index);
  assert.equal(apply(after, undoChange(change, after, new Set())), MEMORY);
  // The owner edited the tidy-up's new line since: their edit stays, and the old line stays out.
  const edited = after.replace("Owner moved to Tokyo.", "Owner moved to Osaka.");
  const undone = apply(edited, undoChange(change, edited, new Set()));
  assert.equal(undone, edited);
  // A later change touched the line: it is left alone too.
  assert.equal(apply(after, undoChange(change, after, new Set(["Owner moved to Tokyo."]))), after);
});

test("a line in use again takes today's date and moves up: not archived, not counted as taken out", () => {
  // Release steps were used again tonight; the owner's undated link line can't be redated; an older date is ignored.
  const index = `# Memory

One line per fact, newest first. Longer notes go in memory/<topic>.md.
- 2026-12-07 Release steps: build, tag, push.
- 2026-12-05 Owner prefers short replies.
- 2026-11-01 The weekly report goes out on Mondays. · from: another agent
- 2026-12-02 Release lesson: run the tests before tagging.
- 2026-12-07 [Paseo hosts](paseo-hosts.md) — Mac mini and Ubuntu
`;
  const checked = checkDraft(MEMORY, draft(index));
  assert.ok("plan" in checked, JSON.stringify(checked));
  assert.deepEqual([...checked.plan.redated], ["Release steps: build, tag, push."]);
  const asked = changeFor(checked.plan, MEMORY);
  assert.ok(!("refused" in asked));
  const next = apply(MEMORY, asked);
  assert.equal(
    next,
    MEMORY.replace("- 2026-12-03 Release steps: build, tag, push.\n", "").replace("- 2026-12-05", "- 2026-12-07 Release steps: build, tag, push.\n- 2026-12-05"),
  );
  const made = diff(MEMORY, next);
  assert.equal(fileLines(checked.plan, made.removed, "2026-12-07").size, 0);
  const summary = summaryOf(checked.plan, asked, made, new Map());
  assert.deepEqual([summary.learned, summary.moved, summary.merged, summary.refreshed], [[], 0, 0, 1]);
  // Redating every fact is within the cap on lines taken out.
  const all = MEMORY.replace(/- 2026-12-0\d/g, "- 2026-12-07");
  assert.ok("plan" in checkDraft(MEMORY, draft(all)));
});

test("the old and new intro lines are not facts", () => {
  const text = `# Memory\n\n${INTRO}\nOne line per fact, newest first. Longer notes go in memory/<topic>.md.\n- 2026-12-05 Owner prefers short replies.\n`;
  assert.deepEqual(facts(text).map((f) => f.text), ["Owner prefers short replies."]);
});

test("indexHead cuts MEMORY.md at the line cap or the byte cap, whichever comes first", () => {
  const short = Array.from({ length: INDEX_LINE_CAP + 5 }, (_, i) => `- 2026-12-01 Fact ${i}`).join("\n");
  assert.equal(indexHead(short).lines.length, INDEX_LINE_CAP);
  assert.ok(indexHead(short).cut);
  const long = Array.from({ length: 40 }, (_, i) => `- 2026-12-01 Fact ${i} ${"x".repeat(400)}`).join("\n");
  const head = indexHead(long);
  assert.ok(head.cut && head.lines.length < 40);
  assert.ok(Buffer.byteLength(head.lines.join("\n")) <= INDEX_BYTE_CAP);
  assert.deepEqual(indexHead("# Memory\n- 2026-12-01 One fact.\n"), { lines: ["# Memory", "- 2026-12-01 One fact."], cut: false });
});

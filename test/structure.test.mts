// node --test test/structure.test.mts
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

registerHooks({
  resolve: (specifier, context, next) => {
    try {
      return next(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".")) throw error;
      return next(`${specifier}.ts`, context);
    }
  },
});

const { isGenericName, isTopicPath, pointersIn, scanStructure, structureReportText, traceFacts, traceRefusal, traceWarnings } = await import(
  "../server/structure.ts"
);

const bullets = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `- ${prefix} rule number ${i + 1} about ${prefix} handling`);

const CATCH_ALL = [
  "# Workflows & Notes",
  "",
  "## Daily Briefing",
  "- Briefing goes out at 08:00 as a Feishu Docx link.",
  "- Copilot news: normally zero items, at most one major.",
  "## Reimbursements",
  "- Root directory is WFH-PersonalOffice/Reimbursements.",
  "- Group all materials for one event in one folder.",
  "- International trips use structured numbered filenames.",
  "## Schengen Visa",
  "- Keep only official links and a concise checklist.",
  "",
].join("\n");

const ENV = ["# Environment", ...["Sync", "Machines", "Paseo", "Accounts", "Desktop", "Tooling"].flatMap((h) => [`## ${h}`, ...bullets(h.toLowerCase(), 4)])].join("\n");

const MEMORY = [
  "# Memory",
  "",
  "One line per fact, newest first. Longer notes go in memory/<topic>.md.",
  "- 2026-12-10 Briefing and office conventions live in `memory/workflows-and-notes.md`.",
  "- 2026-12-09 Environment details in `memory/environment.md`.",
  "- [Old hosts](hosts.md) — retired",
  "",
].join("\n");

function fixture(): Map<string, string> {
  return new Map([
    ["MEMORY.md", MEMORY],
    ["workflows-and-notes.md", CATCH_ALL],
    ["environment.md", ENV],
    ["stray.md", "# Stray\n- one lonely fact about the printer.\n"],
    ["archive.md", "- 2026-11-01 old fact · archived 2026-12-01\n"],
    ["tidy-log.md", "# Memory Tidy Log\n\n## 2026-12-10 · 3 chats\n- did things\n"],
    ["journal/2026-12.md", "# Journal 2026-12\n- 2026-12-03 | item #11 | done | built the podcast tool\n"],
  ]);
}

test("generic names: every part generic; a specific part makes it specific", () => {
  assert.equal(isGenericName("workflows-and-notes.md"), true);
  assert.equal(isGenericName("misc.md"), true);
  assert.equal(isGenericName("environment-and-tools.md"), false);
  assert.equal(isGenericName("reimbursement-notes.md"), false);
});

test("topic paths leave out MEMORY.md, archive, tidy-log and journal logs", () => {
  assert.equal(isTopicPath("environment.md"), true);
  for (const rel of ["MEMORY.md", "archive.md", "tidy-log.md", "journal/2026-12.md"]) assert.equal(isTopicPath(rel), false, rel);
});

test("pointers: memory/x.md mentions and [Title](x.md) links, never the intro's memory/<topic>.md", () => {
  assert.deepEqual([...pointersIn(MEMORY)].sort(), ["environment.md", "hosts.md", "workflows-and-notes.md"]);
});

test("scan flags a generic catch-all, a large focused file, a tiny orphan and a dangling pointer", () => {
  const { topics, signals } = scanStructure(fixture());
  assert.deepEqual(topics.map((t) => t.path), ["environment.md", "stray.md", "workflows-and-notes.md"]);
  const kinds = (path: string) => signals.filter((s) => s.path === path).map((s) => s.kind).sort();
  assert.deepEqual(kinds("workflows-and-notes.md"), ["catch-all"]);
  assert.deepEqual(kinds("environment.md"), ["large"]);
  assert.deepEqual(kinds("stray.md"), ["orphan", "tiny"]);
  assert.deepEqual(kinds("hosts.md"), ["dangling"]);
  assert.equal(signals.some((s) => s.path.startsWith("journal/")), false);
  const text = structureReportText({ topics, signals });
  assert.match(text, /memory\/workflows-and-notes\.md \| .* \| 3 \| 6 \| catch-all/);
});

test("scan reports identical lines shared by two topic files", () => {
  const files = fixture();
  files.set("reimbursements.md", "# Reimbursements\n- Group all materials for one event in one folder.\n- Another reimbursement fact that is long enough.\n- A third reimbursement fact here.\n");
  const dup = scanStructure(files).signals.find((s) => s.kind === "duplicate");
  assert.equal(dup?.path, "reimbursements.md + workflows-and-notes.md");
});

test("trace: a clean split moves every fact and loses nothing", () => {
  const before = fixture();
  const after = new Map(before);
  after.delete("workflows-and-notes.md");
  after.set("daily-briefing.md", "# Daily Briefing\n\n- Briefing goes out at 08:00 as a Feishu Docx link.\n- Copilot news: normally zero items, at most one major.\n");
  after.set(
    "reimbursements-and-travel.md",
    "# Reimbursements & Travel\n\n## Reimbursements\n- Root directory is WFH-PersonalOffice/Reimbursements.\n- Group all materials for one event in one folder.\n- International trips use structured numbered filenames.\n\n## Schengen Visa\n- Keep only official links and a concise checklist.\n",
  );
  after.set("MEMORY.md", MEMORY.replace("`memory/workflows-and-notes.md`", "`memory/daily-briefing.md` and `memory/reimbursements-and-travel.md`"));
  const t = traceFacts(before, after);
  assert.deepEqual(t.lost, []);
  assert.deepEqual(t.unsourced, []);
  assert.deepEqual(t.moves, [
    { from: "workflows-and-notes.md", to: "reimbursements-and-travel.md", lines: 4 },
    { from: "workflows-and-notes.md", to: "daily-briefing.md", lines: 2 },
  ]);
  assert.equal(traceRefusal(t), null);
  // hosts.md was already dangling before the review and is still reported.
  assert.deepEqual(traceWarnings(t, after), { lost: [], unsourced: [], dangling: ["hosts.md"] });
});

test("trace: a few dropped or invented lines are warnings; many are a refusal", () => {
  const before = fixture();
  const small = new Map(before);
  small.set("workflows-and-notes.md", CATCH_ALL.replace("- Keep only official links and a concise checklist.\n", "- Visa appointments must be booked through the embassy portal.\n"));
  const t = traceFacts(before, small);
  assert.deepEqual(t.lost, ["memory/workflows-and-notes.md: - Keep only official links and a concise checklist."]);
  assert.deepEqual(t.unsourced, ["memory/workflows-and-notes.md: - Visa appointments must be booked through the embassy portal."]);
  assert.equal(traceRefusal(t), null);
  assert.equal(traceWarnings(t, small)?.lost.length, 1);

  const wiped = new Map(before);
  wiped.set("environment.md", "# Environment\n");
  const t2 = traceFacts(before, wiped);
  assert.equal(t2.lost.length, 24);
  assert.match(traceRefusal(t2) ?? "", /lost track of 24 of \d+ fact lines/);

  const invented = new Map(before);
  invented.set("ideas.md", Array.from({ length: 11 }, (_, i) => `- Completely novel invented claim ${i} zebra${i} quasar${i}`).join("\n"));
  assert.match(traceRefusal(traceFacts(before, invented)) ?? "", /added 11 facts with no source/);
});

test("trace: archiving a fact keeps it traced", () => {
  const before = fixture();
  const after = new Map(before);
  after.set("stray.md", "<!-- gone -->\n");
  after.delete("stray.md");
  after.set("archive.md", `${before.get("archive.md")}- one lonely fact about the printer · archived 2026-12-13\n`);
  const t = traceFacts(before, after);
  assert.deepEqual(t.lost, []);
  assert.deepEqual(t.moves, [{ from: "stray.md", to: "archive.md", lines: 1 }]);
});

test("trace: MEMORY.md pointer lines to files the review created or removed are pointer edits, not facts", () => {
  const before = new Map([
    ["MEMORY.md", "# Memory\n- 2026-12-05 Printers and visas are in `memory/misc.md`.\n- [Hosts](hosts.md) — Mac mini\n- 2026-12-01 Lab group meets on Thursdays at the seminar room (`memory/style.md`).\n"],
    ["misc.md", "# Misc\n## Printers\n- The office printer HP-4300 is on floor 3.\n## Visas\n- Visa photos must be 35x45 mm.\n"],
    ["style.md", "# Style\n- Short replies, no emoji.\n"],
  ]);
  const after = new Map([
    ["MEMORY.md", "# Memory\n- [Printers](printers.md) — office printers\n- [Visas](visas.md) — visa rules\n"],
    ["printers.md", "# Printers\n- The office printer HP-4300 is on floor 3.\n"],
    ["visas.md", "# Visas\n- Visa photos must be 35x45 mm.\n"],
    ["style.md", "# Style\n- Short replies, no emoji.\n"],
  ]);
  const t = traceFacts(before, after);
  // The misc.md and hosts.md pointers and the new link lines are not reported; a dropped fact pointing at a kept file still is.
  assert.deepEqual(t.lost, ["memory/MEMORY.md: - 2026-12-01 Lab group meets on Thursdays at the seminar room (`memory/style.md`)."]);
  assert.deepEqual(t.unsourced, []);
});

test("trace: deleting or inventing MEMORY.md facts that point at a split file is still caught", () => {
  const before = new Map([
    ["MEMORY.md", "# Memory\n- 2026-12-08 Pay invited postdoc speakers as expert consultation fees, with approval form and signed receipt (`memory/workflows-and-notes.md`).\n- [Workflows](workflows-and-notes.md) — briefing and office rules\n"],
    ["workflows-and-notes.md", "# Workflows\n## Briefing\n- Briefing goes out at 08:00 as a Feishu Docx link.\n## Reimbursements\n- Root directory is WFH-PersonalOffice/Reimbursements.\n"],
  ]);
  const after = new Map([
    ["MEMORY.md", "# Memory\n- 2026-12-12 Owner decided to cancel the daily briefing permanently (`memory/daily-briefing.md`).\n- [Briefing](daily-briefing.md) — briefing\n- [Reimbursements](reimbursements.md) — office money\n"],
    ["daily-briefing.md", "# Daily Briefing\n- Briefing goes out at 08:00 as a Feishu Docx link.\n"],
    ["reimbursements.md", "# Reimbursements\n- Root directory is WFH-PersonalOffice/Reimbursements.\n"],
  ]);
  const t = traceFacts(before, after);
  assert.equal(t.lost.length, 1);
  assert.match(t.lost[0]!, /expert consultation fees/);
  assert.deepEqual(t.unsourced, ["memory/MEMORY.md: - 2026-12-12 Owner decided to cancel the daily briefing permanently (`memory/daily-briefing.md`)."]);
});

test("trace: a topic detail dropped while MEMORY.md still summarises it counts as lost", () => {
  const before = new Map([
    ["MEMORY.md", "# Memory\n- 2026-12-04 Daily briefing podcast: compact under-10-minute MiniMax audio posted to Slack (`memory/briefing.md`).\n"],
    ["briefing.md", "# Briefing\n- Podcast: compact under-10-minute MiniMax audio, posted to Slack.\n- Briefing goes out at 08:00 as a Feishu Docx link.\n"],
  ]);
  const after = new Map(before);
  after.set("briefing.md", "# Briefing\n- Briefing goes out at 08:00 as a Feishu Docx link.\n");
  assert.deepEqual(traceFacts(before, after).lost, ["memory/briefing.md: - Podcast: compact under-10-minute MiniMax audio, posted to Slack."]);
});

test("bold label bullets are headings, other bots' memory paths are not pointers, imported-* files are not topics", () => {
  const before = new Map([["MEMORY.md", "# Memory\n"], ["briefing.md", "# Briefing\n- **Software watch**:\n  - Scope: SiYuan, Paseo, Tokdash.\n"]]);
  const after = new Map([["MEMORY.md", "# Memory\n"], ["briefing.md", "# Briefing\n## Software watch\n- Scope: SiYuan, Paseo, Tokdash.\n"]]);
  assert.deepEqual(traceFacts(before, after).lost, []);
  assert.deepEqual([...pointersIn("Orca's notes live in `~/Bots/orca/memory/piflux.md`; ours in `memory/env.md`.")], ["env.md"]);
  assert.equal(isTopicPath("imported-hermes-default.md"), false);
});

test("trace: a short dated MEMORY.md claim pointing at a new file is unsourced; an undated link line is not", () => {
  const before = new Map([["MEMORY.md", "# Memory\n- [Misc](misc.md) — misc\n"], ["misc.md", "# Misc\n## Printers\n- The office printer HP-4300 is on floor 3.\n"]]);
  const after = new Map([
    ["MEMORY.md", "# Memory\n- [Printers](printers.md) — office printer\n- 2026-12-12 Briefing cancelled permanently (`./memory/printers.md`).\n"],
    ["printers.md", "# Printers\n- The office printer HP-4300 is on floor 3.\n"],
  ]);
  const t = traceFacts(before, after);
  assert.deepEqual(t.unsourced, ["memory/MEMORY.md: - 2026-12-12 Briefing cancelled permanently (`./memory/printers.md`)."]);
  assert.deepEqual(t.lost, []);
  assert.deepEqual([...pointersIn("see ./memory/printers.md and memory/a.md")].sort(), ["a.md", "printers.md"]);
});

test("trace: a MEMORY.md fact that survives only in a topic file is reported as demoted, not lost", () => {
  const before = new Map([["MEMORY.md", "# Memory\n- 2026-12-01 Weekly report goes out on Fridays to the whole lab group.\n"], ["reports.md", "# Reports\n- Reports are PDF.\n- Another report rule.\n- Third report rule.\n"]]);
  const after = new Map([["MEMORY.md", "# Memory\n- [Reports](reports.md) — reports\n"], ["reports.md", "# Reports\n- 2026-12-01 Weekly report goes out on Fridays to the whole lab group.\n- Reports are PDF.\n- Another report rule.\n- Third report rule.\n"]]);
  const t = traceFacts(before, after);
  assert.deepEqual(t.lost, []);
  assert.deepEqual(t.demoted, ["- 2026-12-01 Weekly report goes out on Fridays to the whole lab group. → memory/reports.md"]);
  assert.deepEqual(traceWarnings(t, after)?.demoted, t.demoted);
  assert.equal(traceRefusal(t), null);
});

test("trace: an overlong MEMORY.md line demoted to a summary + pointer is preserved, not lost, unsourced or demoted", () => {
  const long = "- 2026-12-13 Paseo custom fork b854b754f runs 0.21.5 on Mac mini, ubuntu-ts and mba-ts, rebuilt by sync-upstream.sh with rerere replaying the import conflict.";
  const before = new Map([["MEMORY.md", `# Memory\n${long}\n`], ["paseo-setup.md", "# Paseo setup\n- Daemon restarts with paseo restart.\n- Profiles live in config.json.\n"]]);
  const after = new Map([
    ["MEMORY.md", "# Memory\n- 2026-12-13 Paseo custom fork runs on all three hosts (`memory/paseo-setup.md`).\n"],
    ["paseo-setup.md", `# Paseo setup\n- Daemon restarts with paseo restart.\n- Profiles live in config.json.\n## Custom fork\n${long}\n`],
  ]);
  const t = traceFacts(before, after);
  assert.deepEqual([t.lost, t.unsourced, t.demoted], [[], [], []]);
  assert.equal(traceRefusal(t), null);
  assert.equal(traceWarnings(t, after), undefined);
  // A summary with words the original never had is still a new claim.
  const invented = new Map([...after, ["MEMORY.md", "# Memory\n- 2026-12-13 Owner wants Windows support for every plugin soon (`memory/paseo-setup.md`).\n"]]);
  const u = traceFacts(before, invented);
  assert.equal(u.unsourced.length, 1);
  assert.equal(u.demoted.length, 1);
});

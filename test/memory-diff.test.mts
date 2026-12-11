// node --test test/memory-diff.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";
import { diffSummaryText, groupMemoryDiff } from "../shared/memory-diff.ts";

test("pairs 1->1 rewrites, N->1 merges, minor formatting polishes, and keeps pure adds/removes separate", () => {
  const removed = [
    "- 2026-12-10 Orca fully retired on all hosts: autostart removed (macmini LaunchAgent local.orca.serve, ubuntu user unit orca-standalone.service), hooks stripped, apps deleted.",
    "- 2026-11-30 Daily briefing: Feishu Docx only via `lark-cli`, <48h news, Copilot 0 normally.",
    "- 2026-11-30 Office & notes conventions (Reimbursements layout/naming, `lark-cli` bot vs user identity, visa checklist) live in `memory/workflows-and-notes.md`.",
    "- 2026-12-05 Owner welcomes the agent that runs host-settings skills (such as update-paseo and update-tokdash) to improve them.",
    "- 2026-12-09 Chinese academic CVs dropped the 技能 section.",
  ];
  const added = [
    "- 2026-12-11 `paseo-minimax-tts` supports optional LLM speech cleaning (`Off`/`Smart`/`Always`).",
    "- 2026-12-10 Orca fully retired on all hosts (autostart removed, hooks stripped, apps deleted; details in `memory/environment-and-tools.md`).",
    "- 2026-11-30 Daily briefing & office/notes conventions (Feishu Docx only, <48h news, Reimbursements, `lark-cli` identities, visa checklist) live in `memory/workflows-and-notes.md`.",
    "- 2026-12-05 Owner welcomes the agent that runs host-settings skills (such as `update-paseo` and `update-tokdash`) to improve them.",
  ];

  const g = groupMemoryDiff(added, removed);
  assert.equal(g.added.length, 1);
  assert.match(g.added[0]!, /paseo-minimax-tts/);

  assert.equal(g.changed.length, 2);
  assert.equal(g.changed[0]!.kind, "merged");
  assert.equal(g.changed[0]!.from.length, 2);
  assert.equal(g.changed[1]!.kind, "updated");
  assert.match(g.changed[1]!.to, /Orca fully retired/);

  assert.equal(g.polished.length, 1);
  assert.match(g.polished[0]!.to, /update-paseo/);

  assert.equal(g.removed.length, 1);
  assert.match(g.removed[0]!, /Chinese academic CVs/);

  assert.equal(diffSummaryText(g), "1 added · 1 merged · 1 updated · 1 minor · 1 removed");
});

test("handles Chinese text pairing via CJK bigrams and empty sides cleanly", () => {
  const g1 = groupMemoryDiff(
    ["- 2026-12-11 pifluxpaper 交叉点分析告一段落：数据仓库 #52 已合并，eqL 与 eqL2 待定"],
    ["- 2026-12-10 pifluxpaper 交叉点分析告一段落：数据仓库 #52 已合并，以 eqL2 为主数据集"],
  );
  assert.equal(g1.added.length, 0);
  assert.equal(g1.removed.length, 0);
  assert.equal(g1.changed.length + g1.polished.length, 1);

  const g2 = groupMemoryDiff(["- 2026-12-11 Brand new fact."], []);
  assert.deepEqual(g2, { added: ["- 2026-12-11 Brand new fact."], changed: [], polished: [], removed: [] });
});

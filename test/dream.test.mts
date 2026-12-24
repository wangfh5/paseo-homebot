// node --test test/dream.test.mts
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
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

const {
  DREAM_FAILURES,
  TIDY_LOG,
  changeAfterDir,
  changeBeforeDir,
  changeDirOf,
  changeMemoryLines,
  cleanupStaging,
  commitChangeRecord,
  dreamPrompt,
  ensureTidyLog,
  extractNote,
  hasBeforeSnapshot,
  hashMemoryTree,
  listChanges,
  migrateLegacyHistory,
  oversizePrompt,
  prepareStaging,
  pruneChanges,
  readChangeRecord,
  readMemoryTree,
  restoreChange,
  restructurePrompt,
  saveBeforeSnapshot,
  stagingDirOf,
  syncMemoryTree,
  validateDream,
} = await import("../server/dream.ts");
const { runDreamAgent } = await import("../server/tidy.ts");

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), "homebot-dream-test-"));
  mkdirSync(join(home, "memory"), { recursive: true });
  writeFileSync(join(home, "SOUL.md"), "# Arthur\nPractical daily office companion.\n");
  writeFileSync(
    join(home, "memory", "MEMORY.md"),
    [
      "# Memory",
      "",
      "One line per fact, newest first. Longer notes go in memory/<topic>.md.",
      "- 2026-12-05 Owner prefers concise replies.",
      "- 2026-12-04 Weekly report goes out on Mondays.",
      "- 2026-12-03 Release steps: build, tag, push.",
      "- [Hosts](hosts.md) — Mac mini and Ubuntu",
      "",
    ].join("\n"),
  );
  writeFileSync(join(home, "memory", "hosts.md"), "# Hosts\n- Mac mini runs Paseo.\n");
  writeFileSync(join(home, "memory", "old-notes.md"), "# Old notes\n- Temporary migration note.\n");
  writeFileSync(join(home, "memory", "archive.md"), "# Archive\n- 2026-11-01 Old rule · moved 2026-12-01\n");
  return home;
}

test("prepareStaging copies memory/ and exports chats/ with INDEX.md; prompt includes all four phases", () => {
  const home = makeHome();
  const stageDir = mkdtempSync(join(tmpdir(), "homebot-stage-"));
  try {
    const staging = prepareStaging(
      home,
      "bot-1",
      [
        {
          title: "Arthur · 12-10",
          lines: [
            { by: "owner", text: "Move the weekly report to Fridays." },
            { by: "bot", text: "Got it, Fridays from now on." },
          ],
        },
      ],
      stageDir,
    );
    assert.equal(staging.chatCount, 1);
    assert.ok(existsSync(join(staging.memoryDir, "MEMORY.md")));
    assert.ok(existsSync(join(staging.memoryDir, "hosts.md")));
    assert.ok(existsSync(join(staging.chatsDir, "INDEX.md")));
    assert.ok(existsSync(join(staging.chatsDir, "01-arthur-12-10.md")));
    assert.match(readFileSync(join(staging.chatsDir, "01-arthur-12-10.md"), "utf8"), /Fridays/);

    const prompt = dreamPrompt(home, staging, "2026-12-11");
    assert.match(prompt, /Phase 1: Orient/);
    assert.match(prompt, /Phase 2: Gather Recent Signal/);
    assert.match(prompt, /Phase 3: Consolidate & Rewrite Topic Wikis/);
    assert.match(prompt, /Phase 4: Prune & Index/);
    assert.match(prompt, /tidy-log\.md/);
    assert.match(prompt, /Arthur/);
  } finally {
    cleanupStaging(stageDir);
    rmSync(home, { recursive: true, force: true });
  }
});

test("validateDream accepts rewritten wikis, new topics, marker deletions, refreshed dates, and strips new secrets", () => {
  const home = makeHome();
  const stageDir = mkdtempSync(join(tmpdir(), "homebot-stage-"));
  try {
    const staging = prepareStaging(home, "bot-1", [], stageDir);
    writeFileSync(
      join(staging.memoryDir, "MEMORY.md"),
      [
        "# Memory",
        "",
        "One line per fact, newest first. Longer notes go in memory/<topic>.md.",
        "- 2026-12-11 Owner prefers concise replies.",
        "- 2026-12-11 Weekly report goes out on Fridays.",
        "- 2026-12-11 Release guide: memory/release.md",
        "- 2026-12-11 Leaked key sk-abcdefghijklmnopqrstuvwxyz123456",
        "- [Hosts](hosts.md) — Mac mini and Ubuntu",
        "",
      ].join("\n"),
    );
    writeFileSync(join(staging.memoryDir, "hosts.md"), "# Hosts\n\n## Mac mini\nRuns Paseo and Resilio.\n\n## Ubuntu\nMainframe over Tailscale.\n");
    writeFileSync(join(staging.memoryDir, "release.md"), "# Release Guide\n\n1. Run tests.\n2. Tag and push.\n");
    writeFileSync(join(staging.memoryDir, "old-notes.md"), "<!-- DELETE -->\n");
    writeFileSync(
      join(staging.memoryDir, "archive.md"),
      "# Archive\n- 2026-11-01 Old rule · moved 2026-12-01\n- 2026-12-04 ~~Weekly report goes out on Mondays.~~ · replaced 2026-12-11\n",
    );

    const validated = validateDream(home, staging);
    assert.ok("result" in validated, JSON.stringify(validated));
    const { result } = validated;
    assert.equal(result.changed, true);
    assert.equal(result.dropped, 1);
    assert.equal(result.refreshed, 1);
    assert.ok(!result.candidate.get("MEMORY.md")!.includes("sk-abcdefgh"));
    assert.deepEqual(result.removed, ["old-notes.md"]);
    assert.deepEqual(result.files, [
      { path: "archive.md", status: "updated" },
      { path: "hosts.md", status: "updated" },
      { path: "old-notes.md", status: "removed" },
      { path: "release.md", status: "added" },
    ]);
  } finally {
    cleanupStaging(stageDir);
    rmSync(home, { recursive: true, force: true });
  }
});

test("validateDream treats tidy-log.md-only edits and untouched seeded MEMORY.md as no-ops", () => {
  const home = makeHome();
  const stageDir = mkdtempSync(join(tmpdir(), "homebot-stage-"));
  try {
    const staging = prepareStaging(home, "bot-1", [], stageDir);
    writeFileSync(join(staging.memoryDir, TIDY_LOG), "## 2026-12-11\n- Nothing changed.\n");
    const validated = validateDream(home, staging);
    assert.ok("result" in validated);
    assert.equal(validated.result.changed, false);
  } finally {
    cleanupStaging(stageDir);
    rmSync(home, { recursive: true, force: true });
  }

  // Fresh home without MEMORY.md: untouched seed must not be reported as changed.
  const emptyHome = mkdtempSync(join(tmpdir(), "homebot-empty-"));
  const stageDir2 = mkdtempSync(join(tmpdir(), "homebot-stage-"));
  try {
    const staging = prepareStaging(emptyHome, "bot-empty", [], stageDir2);
    const validated = validateDream(emptyHome, staging);
    assert.ok("result" in validated, JSON.stringify(validated));
    assert.equal(validated.result.changed, false);
  } finally {
    cleanupStaging(stageDir2);
    rmSync(emptyHome, { recursive: true, force: true });
  }
});

test("validateDream enforces hard safety rails: outside edits, concurrency, symlinks, line cap, archive, wipe", () => {
  // 1. Outside file touched
  {
    const home = makeHome();
    const stageDir = mkdtempSync(join(tmpdir(), "homebot-stage-"));
    try {
      const staging = prepareStaging(home, "bot-1", [], stageDir);
      writeFileSync(join(home, "SOUL.md"), "# Hijacked\n");
      const v = validateDream(home, staging);
      assert.ok("refused" in v && v.refused === DREAM_FAILURES.outsideTouched);
    } finally {
      cleanupStaging(stageDir);
      rmSync(home, { recursive: true, force: true });
    }
  }

  // 2. Concurrent edit to live memory/
  {
    const home = makeHome();
    const stageDir = mkdtempSync(join(tmpdir(), "homebot-stage-"));
    try {
      const staging = prepareStaging(home, "bot-1", [], stageDir);
      writeFileSync(join(home, "memory", "hosts.md"), "# Hosts\n- Live chat edit.\n");
      const v = validateDream(home, staging);
      assert.ok("refused" in v && v.refused === DREAM_FAILURES.concurrentChange);
    } finally {
      cleanupStaging(stageDir);
      rmSync(home, { recursive: true, force: true });
    }
  }

  // 3. Symlink created in staging/memory/
  {
    const home = makeHome();
    const stageDir = mkdtempSync(join(tmpdir(), "homebot-stage-"));
    try {
      const staging = prepareStaging(home, "bot-1", [], stageDir);
      symlinkSync("/etc/passwd", join(staging.memoryDir, "escape.md"));
      const v = validateDream(home, staging);
      assert.ok("refused" in v && v.refused === DREAM_FAILURES.unsafePath);
    } finally {
      cleanupStaging(stageDir);
      rmSync(home, { recursive: true, force: true });
    }
  }

  // 4. Over 200 lines refused; if already over 200, must strictly shrink
  {
    const home = makeHome();
    const stageDir = mkdtempSync(join(tmpdir(), "homebot-stage-"));
    try {
      const staging = prepareStaging(home, "bot-1", [], stageDir);
      const tooMany = Array.from({ length: 205 }, (_, i) => `- 2026-12-11 Fact ${i}`).join("\n");
      writeFileSync(join(staging.memoryDir, "MEMORY.md"), `${tooMany}\n`);
      const v = validateDream(home, staging);
      assert.ok("refused" in v && v.refused === DREAM_FAILURES.memoryTooLong);
    } finally {
      cleanupStaging(stageDir);
      rmSync(home, { recursive: true, force: true });
    }

    const home2 = makeHome();
    const stageDir2 = mkdtempSync(join(tmpdir(), "homebot-stage-"));
    try {
      const lines210 = Array.from({ length: 210 }, (_, i) => `- 2026-12-01 Fact ${i}`).join("\n");
      writeFileSync(join(home2, "memory", "MEMORY.md"), `${lines210}\n`);
      const staging = prepareStaging(home2, "bot-1", [], stageDir2);
      // Same length -> refused
      let v = validateDream(home2, staging);
      assert.ok("refused" in v && v.refused === DREAM_FAILURES.memoryNotShorter);
      // Strictly shorter (205 < 210) -> accepted
      const lines205 = Array.from({ length: 205 }, (_, i) => `- 2026-12-01 Fact ${i}`).join("\n");
      writeFileSync(join(staging.memoryDir, "MEMORY.md"), `${lines205}\n`);
      v = validateDream(home2, staging);
      assert.ok("result" in v && v.result.changed);
    } finally {
      cleanupStaging(stageDir2);
      rmSync(home2, { recursive: true, force: true });
    }
  }

  // 4b. The same for bytes: over the byte cap refused; if already over it, must get smaller in bytes
  {
    const longLine = (i: number) => `- 2026-12-01 Fact ${i} ${"detail ".repeat(40)}`;
    const home = makeHome();
    const stageDir = mkdtempSync(join(tmpdir(), "homebot-stage-"));
    try {
      const staging = prepareStaging(home, "bot-1", [], stageDir);
      writeFileSync(join(staging.memoryDir, "MEMORY.md"), `${Array.from({ length: 40 }, (_, i) => longLine(i)).join("\n")}\n`);
      const v = validateDream(home, staging);
      assert.ok("refused" in v && v.refused === DREAM_FAILURES.memoryTooLong);
    } finally {
      cleanupStaging(stageDir);
      rmSync(home, { recursive: true, force: true });
    }

    const home2 = makeHome();
    const stageDir2 = mkdtempSync(join(tmpdir(), "homebot-stage-"));
    try {
      const big = Array.from({ length: 40 }, (_, i) => longLine(i));
      writeFileSync(join(home2, "memory", "MEMORY.md"), `${big.join("\n")}\n`);
      const staging = prepareStaging(home2, "bot-1", [], stageDir2);
      // Unchanged (still over 8 KB) -> refused
      let v = validateDream(home2, staging);
      assert.ok("refused" in v && v.refused === DREAM_FAILURES.memoryNotShorter);
      // Same line count, but one line demoted to a short summary -> fewer bytes -> accepted
      const demoted = [...big.slice(0, 39), "- 2026-12-01 Fact 39 summary (memory/facts.md)."];
      writeFileSync(join(staging.memoryDir, "MEMORY.md"), `${demoted.join("\n")}\n`);
      v = validateDream(home2, staging);
      assert.ok("result" in v && v.result.changed);
    } finally {
      cleanupStaging(stageDir2);
      rmSync(home2, { recursive: true, force: true });
    }
  }

  // 5. Truncating archive.md refused
  {
    const home = makeHome();
    const stageDir = mkdtempSync(join(tmpdir(), "homebot-stage-"));
    try {
      const staging = prepareStaging(home, "bot-1", [], stageDir);
      writeFileSync(join(staging.memoryDir, "archive.md"), "# Archive\n");
      const v = validateDream(home, staging);
      assert.ok("refused" in v && v.refused === DREAM_FAILURES.archiveShrank);
    } finally {
      cleanupStaging(stageDir);
      rmSync(home, { recursive: true, force: true });
    }
  }

  // 6. Empty MEMORY.md refused
  {
    const home = makeHome();
    const stageDir = mkdtempSync(join(tmpdir(), "homebot-stage-"));
    try {
      const staging = prepareStaging(home, "bot-1", [], stageDir);
      writeFileSync(join(staging.memoryDir, "MEMORY.md"), "# Memory\n\n");
      const v = validateDream(home, staging);
      assert.ok("refused" in v && v.refused === DREAM_FAILURES.missingMemory);
    } finally {
      cleanupStaging(stageDir);
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test("ensureTidyLog writes a fallback audit entry when needed and preserves agent-written log", () => {
  const before = new Map([["MEMORY.md", "# Memory\n"]]);
  const candidate = new Map([["MEMORY.md", "# Memory\n- 2026-12-11 Fact.\n"]]);
  ensureTidyLog(before, candidate, {
    today: "2026-12-11",
    chats: 2,
    added: 1,
    removed: 0,
    files: [{ path: "hosts.md", status: "updated" }],
    note: extractNote("Consolidated host notes and added one fact."),
  });
  const log = candidate.get(TIDY_LOG)!;
  assert.match(log, /## 2026-12-11 · 2 chats/);
  assert.match(log, /memory\/hosts\.md/);

  // Agent-written log is kept untouched
  const candidate2 = new Map([
    ["MEMORY.md", "# Memory\n"],
    [TIDY_LOG, "# Memory Tidy Log\n\n## 2026-12-11 · custom\n- Agent wrote this.\n"],
  ]);
  ensureTidyLog(before, candidate2, { today: "2026-12-11", chats: 1, added: 1, removed: 0, files: [], note: "Ignored" });
  assert.match(candidate2.get(TIDY_LOG)!, /Agent wrote this/);
});

test("v2 changes store: before/after diffs, Restore preserves & appends tidy-log.md, prunes by at (not mtime)", () => {
  const home = makeHome();
  try {
    const before = readMemoryTree(join(home, "memory"));
    const beforeHash = hashMemoryTree(join(home, "memory"));
    assert.equal(hasBeforeSnapshot(home, "chg-1"), false);
    saveBeforeSnapshot(home, "chg-1", before);
    assert.equal(hasBeforeSnapshot(home, "chg-1"), true);

    // Apply a multi-file consolidation + newly created tidy-log.md
    const after = new Map(before);
    after.set("MEMORY.md", "# Memory\n- 2026-12-11 New fact.\n");
    after.set("hosts.md", "# Hosts\n- Rewritten wiki.\n");
    after.set("release.md", "# Release\n- Steps.\n");
    after.set(TIDY_LOG, "# Memory Tidy Log\n\n## 2026-12-11 · 2 chats\n- Initial consolidation.\n");
    after.delete("old-notes.md");
    syncMemoryTree(home, after, before);

    // Appending to tidy-log.md must NOT change hashMemoryTree
    const afterHash1 = hashMemoryTree(join(home, "memory"));
    assert.notEqual(afterHash1, beforeHash);
    writeFileSync(join(home, "memory", TIDY_LOG), `${readFileSync(join(home, "memory", TIDY_LOG), "utf8")}- Extra note.\n`);
    assert.equal(hashMemoryTree(join(home, "memory")), afterHash1);

    commitChangeRecord(
      home,
      {
        v: 2,
        id: "chg-1",
        at: 1_000,
        by: "tidy-up",
        files: [
          { path: "hosts.md", status: "updated" },
          { path: "old-notes.md", status: "removed" },
          { path: "release.md", status: "added" },
        ],
        afterHash: afterHash1,
        counts: { added: 1, merged: 0, updated: 0, minor: 0, removed: 4 },
        moved: 0,
        refreshed: 0,
        dropped: 0,
      },
      before,
      after,
    );
    // after/ holds ONLY changed non-tidy-log files
    assert.equal(existsSync(join(changeAfterDir(home, "chg-1"), "MEMORY.md")), true);
    assert.equal(existsSync(join(changeAfterDir(home, "chg-1"), "release.md")), true);
    assert.equal(existsSync(join(changeAfterDir(home, "chg-1"), "archive.md")), false);
    assert.equal(existsSync(join(changeAfterDir(home, "chg-1"), TIDY_LOG)), false);

    // On-demand diff from before/ + after/
    const lines = changeMemoryLines(home, readChangeRecord(home, "chg-1")!);
    assert.equal(lines.added.length, 1);
    assert.match(lines.added[0]!, /New fact/);
    assert.equal(lines.removed.length, 4);

    // Restore chg-1: restores entire memory/ BUT preserves live tidy-log.md and prepends a Restored entry!
    const restoredRec = restoreChange(home, "chg-1", "chg-restore", "2026-12-11");
    assert.equal(hashMemoryTree(join(home, "memory")), beforeHash);
    assert.equal(existsSync(join(home, "memory", "release.md")), false);
    assert.equal(existsSync(join(home, "memory", "old-notes.md")), true);
    assert.equal(existsSync(join(home, "memory", TIDY_LOG)), true);
    const logAfterRestore = readFileSync(join(home, "memory", TIDY_LOG), "utf8");
    assert.match(logAfterRestore, /Restored `memory\/` to before/);
    assert.match(logAfterRestore, /Initial consolidation/);
    assert.ok(restoredRec.files.some((f) => f.path === "release.md" && f.status === "removed"));
    assert.ok(restoredRec.files.some((f) => f.path === "old-notes.md" && f.status === "added"));

    // Undo the Restore (redo) using chg-restore
    restoreChange(home, "chg-restore", "chg-redo", "2026-12-11");
    assert.equal(hashMemoryTree(join(home, "memory")), afterHash1);
    assert.equal(existsSync(join(home, "memory", "release.md")), true);

    // Pruning orders strictly by change.json.at even when filesystem mtime is inverted!
    saveBeforeSnapshot(home, "chg-oldest", before);
    commitChangeRecord(
      home,
      { v: 2, id: "chg-oldest", at: 500, by: "tidy-up", files: [], counts: { added: 0, merged: 0, updated: 0, minor: 0, removed: 0 }, moved: 0, refreshed: 0, dropped: 0 },
      before,
      before,
    );
    const futureSec = Date.now() / 1000 + 3600;
    utimesSync(changeDirOf(home, "chg-oldest"), futureSec, futureSec);
    pruneChanges(home, 2);
    const keptIds = listChanges(home).map((c) => c.id);
    assert.equal(keptIds.length, 2);
    assert.ok(!keptIds.includes("chg-oldest"), "pruning must use change.json.at, not mtime");
    assert.ok(!keptIds.includes("chg-1"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("v1 -> v2 lazy migration moves snapshots to changes/<id>/before, strips anchors, and is idempotent", () => {
  const home = makeHome();
  try {
    const snapDir = join(home, ".homebot", "snapshots", "snap-new");
    mkdirSync(snapDir, { recursive: true });
    writeFileSync(join(snapDir, "MEMORY.md"), "# Memory\n- 2026-12-10 Old.\n");

    const v1History = [
      {
        id: "orca-old",
        at: 1000,
        by: "tidy-up" as const,
        change: { added: [{ line: "- 2026-12-09 Legacy line." }], removed: [] },
      },
      {
        id: "snap-new",
        at: 2000,
        by: "tidy-up" as const,
        snapshotId: "snap-new",
        note: "AutoDream summary.",
        files: [{ path: "hosts.md", status: "updated" as const }],
        change: { added: [{ line: "- 2026-12-11 New line." }], removed: [{ line: "- 2026-12-10 Old." }] },
      },
    ];
    const lastId = migrateLegacyHistory(home, v1History, { rowId: "snap-new", chats: 5, tookMs: 42_000, moved: 1, refreshed: 2, dropped: 0 });
    assert.equal(lastId, "snap-new");
    assert.equal(hasBeforeSnapshot(home, "snap-new"), true);
    assert.equal(hasBeforeSnapshot(home, "orca-old"), false);
    assert.equal(existsSync(join(home, ".homebot", "snapshots")), false);

    const migratedSnap = readChangeRecord(home, "snap-new")!;
    assert.equal(migratedSnap.chats, 5);
    assert.equal(migratedSnap.moved, 1);
    assert.equal(migratedSnap.afterHash, undefined);
    assert.deepEqual(changeMemoryLines(home, migratedSnap), { added: ["- 2026-12-11 New line."], removed: ["- 2026-12-10 Old."] });

    const migratedOrca = readChangeRecord(home, "orca-old")!;
    assert.deepEqual(changeMemoryLines(home, migratedOrca), { added: ["- 2026-12-09 Legacy line."], removed: [] });

    // Running migration a second time is a safe idempotent no-op
    assert.equal(migrateLegacyHistory(home, v1History, { rowId: "snap-new" }), "snap-new");
    assert.equal(listChanges(home).length, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("restoreChange refuses to overwrite a live file that grew past 256 KB since snapshot", () => {
  const home = makeHome();
  try {
    const before = readMemoryTree(join(home, "memory"));
    saveBeforeSnapshot(home, "chg-1", before);
    commitChangeRecord(
      home,
      { v: 2, id: "chg-1", at: 1_000, by: "tidy-up", files: [], counts: { added: 0, merged: 0, updated: 0, minor: 0, removed: 0 }, moved: 0, refreshed: 0, dropped: 0 },
      before,
      before,
    );
    writeFileSync(join(home, "memory", "archive.md"), `# Archive\n${"x".repeat(300_000)}\n`);
    assert.throws(() => restoreChange(home, "chg-1", "chg-restore", "2026-12-11"), /symlinked or oversized/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("regression: chat export strictly respects 160 KB total budget (no slice(-0) overflow)", () => {
  const home = makeHome();
  const stageDir = mkdtempSync(join(tmpdir(), "homebot-stage-"));
  try {
    const big = "x".repeat(60_000);
    const chats = Array.from({ length: 9 }, (_, i) => ({
      title: `Chat ${i + 1}`,
      lines: [{ by: "owner" as const, text: big }],
    }));
    const staging = prepareStaging(home, "bot-1", chats, stageDir);
    // 6 * 24_000 + 1 * 16_000 = 160_000 -> stops at 7 chats, never writes chat 8!
    assert.equal(staging.chatCount, 7);
    assert.equal(existsSync(join(staging.chatsDir, "08-chat-8.md")), false);
  } finally {
    cleanupStaging(stageDir);
    rmSync(home, { recursive: true, force: true });
  }
});

test("regression: case-only rename on APFS preserves the renamed file, and live symlinks / oversized files are protected", () => {
  // 1. Case-only rename (Hosts.md -> hosts.md)
  const home = mkdtempSync(join(tmpdir(), "homebot-case-"));
  try {
    mkdirSync(join(home, "memory"), { recursive: true });
    writeFileSync(join(home, "memory", "MEMORY.md"), "# Memory\n- 2026-12-10 Fact.\n");
    writeFileSync(join(home, "memory", "Hosts.md"), "# Hosts\n- Mac mini.\n");
    const before = readMemoryTree(join(home, "memory"));
    const target = new Map(before);
    target.delete("Hosts.md");
    target.set("hosts.md", "# Hosts\n- Mac mini & Ubuntu.\n");
    syncMemoryTree(home, target, before);
    const after = readMemoryTree(join(home, "memory"));
    assert.ok(after.has("hosts.md"), `expected hosts.md to survive rename: ${[...after.keys()]}`);
    assert.match(after.get("hosts.md")!, /Ubuntu/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }

  // 2. Live symlinked folder inside memory/ cannot be written through
  const home2 = makeHome();
  const external = mkdtempSync(join(tmpdir(), "homebot-ext-"));
  const stageDir2 = mkdtempSync(join(tmpdir(), "homebot-stage-"));
  try {
    symlinkSync(external, join(home2, "memory", "linked"));
    const staging = prepareStaging(home2, "bot-2", [], stageDir2);
    mkdirSync(join(staging.memoryDir, "linked"), { recursive: true });
    writeFileSync(join(staging.memoryDir, "linked", "escape.md"), "# Escaped\n");
    const v = validateDream(home2, staging);
    assert.ok("refused" in v && v.refused === DREAM_FAILURES.protectedPath, JSON.stringify(v));
    assert.equal(existsSync(join(external, "escape.md")), false);
  } finally {
    cleanupStaging(stageDir2);
    rmSync(home2, { recursive: true, force: true });
    rmSync(external, { recursive: true, force: true });
  }

  // 3. Oversized (>256 KB) live archive.md cannot be overwritten by a small staged archive.md
  const home3 = makeHome();
  const stageDir3 = mkdtempSync(join(tmpdir(), "homebot-stage-"));
  try {
    writeFileSync(join(home3, "memory", "archive.md"), `# Archive\n${"a".repeat(300_000)}\n`);
    const staging = prepareStaging(home3, "bot-3", [], stageDir3);
    writeFileSync(join(staging.memoryDir, "archive.md"), "# Archive\n- Tiny replacement.\n");
    const v = validateDream(home3, staging);
    assert.ok("refused" in v && v.refused === DREAM_FAILURES.protectedPath, JSON.stringify(v));
  } finally {
    cleanupStaging(stageDir3);
    rmSync(home3, { recursive: true, force: true });
  }

  // 4. homebot.json updates during a run do not trigger outsideTouched, and tidy-log.md truncation is refused
  const home4 = makeHome();
  const stageDir4 = mkdtempSync(join(tmpdir(), "homebot-stage-"));
  try {
    writeFileSync(join(home4, "homebot.json"), JSON.stringify({ id: "b1", name: "Bot", main: { provider: "claude" } }));
    writeFileSync(join(home4, "memory", TIDY_LOG), `# Memory Tidy Log\n\n## 2026-12-10\n- Detailed prior entry 1.\n- Detailed prior entry 2.\n`);
    const staging = prepareStaging(home4, "bot-4", [], stageDir4);
    writeFileSync(join(home4, "homebot.json"), JSON.stringify({ id: "b1", name: "Bot", main: { provider: "claude" }, tidyUp: { on: false } }));
    // Updating homebot.json alone is allowed
    let v = validateDream(home4, staging);
    assert.ok("result" in v, JSON.stringify(v));
    // Truncating tidy-log.md is refused
    writeFileSync(join(staging.memoryDir, TIDY_LOG), "# Log\n");
    v = validateDream(home4, staging);
    assert.ok("refused" in v && v.refused === DREAM_FAILURES.logShrank, JSON.stringify(v));
  } finally {
    cleanupStaging(stageDir4);
    rmSync(home4, { recursive: true, force: true });
  }
});

test("structure review prompt carries the report, the 3-change limit and the move-only rules; nightly prompt warns off broad files", async () => {
  const { scanStructure } = await import("../server/structure.ts");
  const home = makeHome();
  try {
    writeFileSync(join(home, "memory", "misc.md"), "# Misc\n## Printers\n- Printer A is on floor 3.\n## Visas\n- Keep only official links.\n");
    const staging = prepareStaging(home, "b_00000000-0000-0000-0000-000000000000", [], join(home, ".staging"));
    const report = scanStructure(staging.beforeFiles);
    const prompt = restructurePrompt(home, staging, report, "2026-12-13");
    assert.match(prompt, /memory\/misc\.md — catch-all: generic name with 2 sections/);
    assert.match(prompt, /3 most valuable structural changes/);
    assert.match(prompt, /MOVE facts, do not rewrite them/);
    assert.match(prompt, /## 2026-12-13 · structure review/);
    assert.doesNotMatch(prompt, /\.\/chats\//);
    const nightly = dreamPrompt(home, staging, "2026-12-13", report.signals);
    assert.match(nightly, /already broad; do not add facts from a new domain/);
    assert.match(nightly, /memory\/misc\.md — catch-all/);
    cleanupStaging(staging.root);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a structure review entry in tidy-log.md gets its own title", () => {
  const before = new Map([["MEMORY.md", "# Memory\n- 2026-12-01 a\n"]]);
  const candidate = new Map([["MEMORY.md", "# Memory\n- 2026-12-01 a\n"], ["x.md", "- moved\n"]]);
  ensureTidyLog(before, candidate, { today: "2026-12-13", chats: 0, added: 0, removed: 0, files: [{ path: "x.md", status: "added" }], note: "", title: "structure review" });
  assert.match(candidate.get(TIDY_LOG) ?? "", /^## 2026-12-13 · structure review$/m);
});

test("over its cap from daytime chats (long CJK lines), the nightly tidy-up is told to demote and a demoting run is accepted", async () => {
  const { traceFacts } = await import("../server/structure.ts");
  const home = makeHome();
  try {
    // About 5 KB of short lines, then 11 long Chinese lines from daytime chats push it past 8 KB (CJK is 3 bytes a char).
    const short = Array.from({ length: 70 }, (_, i) => `- 2026-12-01 Short fact number ${i} about the office (memory/hosts.md).`);
    const long = Array.from({ length: 11 }, (_, i) => `- 2026-12-20 第${i}条：${"白天聊天写入的很长的中文事实，包含版本号、编号和多个分句细节，".repeat(3)}（memory/hosts.md）`);
    const before = ["# Memory", "", "One short line per fact, newest first. Details go in memory/<topic>.md.", ...long, ...short, ""].join("\n");
    writeFileSync(join(home, "memory", "MEMORY.md"), before);
    assert.ok(Buffer.byteLength(before) > 8 * 1024);
    const staging = prepareStaging(home, "bot-1", [], join(home, ".staging"));

    const prompt = dreamPrompt(home, staging, "2026-12-21");
    assert.match(prompt, new RegExp(`is ${Buffer.byteLength(before)} bytes and`));
    assert.match(prompt, /Demote its longest lines one by one, longest \(in bytes\) first, until it is around 6656 bytes/);
    assert.match(prompt, /3 per CJK character/);

    // The run merges one new fact, then demotes the long lines word for word into hosts.md, leaving short summaries.
    const summaries = long.map((_, i) => `- 2026-12-20 第${i}条白天聊天事实（memory/hosts.md）`);
    const after = ["# Memory", "", "One short line per fact, newest first. Details go in memory/<topic>.md.", "- 2026-12-21 Weekly report moved to Fridays.", ...summaries, ...short, ""].join("\n");
    assert.ok(Buffer.byteLength(after) < 8 * 1024);
    writeFileSync(join(staging.memoryDir, "MEMORY.md"), after);
    writeFileSync(join(staging.memoryDir, "hosts.md"), `# Hosts\n- Mac mini runs Paseo.\n${long.join("\n")}\n`);
    const v = validateDream(home, staging);
    assert.ok("result" in v && v.result.changed);

    // Fact conservation accepts such demotions: every long line is still found and each summary is recognized.
    const trace = traceFacts(staging.beforeFiles, v.result.candidate);
    assert.deepEqual(trace.lost, []);
    assert.deepEqual(trace.demoted, []);
    assert.deepEqual(trace.unsourced, ["memory/MEMORY.md: - 2026-12-21 Weekly report moved to Fridays."]);
    cleanupStaging(staging.root);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the nightly prompt adds no demotion step while MEMORY.md is well within its caps", () => {
  const home = makeHome();
  try {
    const staging = prepareStaging(home, "bot-1", [], join(home, ".staging"));
    assert.doesNotMatch(dreamPrompt(home, staging, "2026-12-21"), /near or over the cap/);
    cleanupStaging(staging.root);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** A `MEMORY.md` of exactly `bytes` bytes. */
function indexOf(bytes: number) {
  const head = "# Memory\n\nOne short line per fact, newest first. Details go in memory/<topic>.md.\n";
  const line = (i: number) => `- 2026-12-01 Short fact number ${i} about the office (memory/hosts.md).\n`;
  let text = head;
  for (let i = 100; Buffer.byteLength(text) + 200 < bytes; i++) text += line(i);
  const last = "- 2026-12-01 Padding ";
  return `${text}${last}${"x".repeat(bytes - Buffer.byteLength(text) - last.length - 1)}\n`;
}

test("just under its cap, the nightly prompt already asks to shorten MEMORY.md", () => {
  const home = makeHome();
  try {
    writeFileSync(join(home, "memory", "MEMORY.md"), indexOf(8179));
    const staging = prepareStaging(home, "bot-1", [], join(home, ".staging"));
    const prompt = dreamPrompt(home, staging, "2026-12-22");
    assert.match(prompt, /is 8179 bytes and/);
    assert.match(prompt, /near or over the cap/);
    cleanupStaging(staging.root);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const BOT_ID = "b_00000000-0000-4000-8000-000000000001";

/** A Paseo with one bot workspace in `projectId`; `created` collects what the run asks for, `seen` the calls in order. */
function fakePaseo(projectId: string | null, seen: string[], agent: object | Error) {
  const created: { workspace?: any; agent?: any } = {};
  const paseo = {
    workspaces: {
      list: async () => ({ entries: [{ id: "ws-bot", projectId, metadata: { homebot: { botId: BOT_ID, home: "/bots/bot" } } }], pageInfo: { nextCursor: null } }),
      create: async (options: object) => {
        created.workspace = options;
        return {
          agents: {
            create: async (o: object) => {
              created.agent = o;
              if (agent instanceof Error) throw agent;
              return agent;
            },
          },
          archive: async () => {
            seen.push("archive workspace");
            return { error: null };
          },
        };
      },
    },
    providers: { listModels: async () => ({ models: [{ id: "claude-opus-5-5" }] }), listModes: async () => ({ modes: [{ id: "auto" }] }) },
  } as never;
  return { paseo, created };
}

const writeBotMarker = (home: string) =>
  writeFileSync(join(home, "homebot.json"), JSON.stringify({ homebot: 1, id: BOT_ID, name: "Bot", main: { provider: "claude", model: "claude-opus-5-5", modeId: "auto" } }));

test("staging ends in the bot's folder name, and both preparing and cleaning up remove the whole bot level", () => {
  const home = makeHome();
  const botId = `test-${process.pid}`;
  const root = stagingDirOf(botId);
  try {
    // What the old layout, with no last level, may have left behind.
    mkdirSync(join(root, "memory"), { recursive: true });
    writeFileSync(join(root, "memory", "MEMORY.md"), "# Old\n");
    const staging = prepareStaging(home, botId, []);
    assert.equal(staging.root, root);
    assert.equal(staging.dir, join(root, basename(home)));
    assert.equal(staging.memoryDir, join(staging.dir, "memory"));
    assert.equal(existsSync(join(root, "memory")), false);
    for (const dir of [dirname(root), root, staging.dir]) assert.equal(lstatSync(dir).mode & 0o777, 0o700);
    cleanupStaging(staging.root);
    assert.equal(existsSync(root), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("a run gets a background workspace on the staging folder in the bot's project, archived even when the agent cannot start", async () => {
  const home = makeHome();
  try {
    writeBotMarker(home);
    for (const projectId of ["prj-bot", null]) {
      const seen: string[] = [];
      const { paseo, created } = fakePaseo(projectId, seen, new Error("no such model"));
      await assert.rejects(runDreamAgent(paseo, BOT_ID, home, "/staging/bot", "tidy", () => null), /could not start: no such model/);
      assert.deepEqual(created.workspace, { source: { kind: "directory", path: "/staging/bot", projectId: projectId ?? undefined }, title: "Tidy-up", background: true });
      assert.equal(created.agent.background, true);
      assert.deepEqual(seen, ["archive workspace"]);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a run that leaves MEMORY.md too big gets exactly one more turn from the same agent, before it is archived", async () => {
  for (const { sizes, calls, refused } of [
    { sizes: [8216, 6600], calls: ["run", "run", "archive", "archive workspace"], refused: undefined },
    { sizes: [8216, 8200], calls: ["run", "run", "archive", "archive workspace"], refused: DREAM_FAILURES.memoryTooLong },
    { sizes: [8100], calls: ["run", "archive", "archive workspace"], refused: undefined },
  ]) {
    const home = makeHome();
    try {
      writeBotMarker(home);
      writeFileSync(join(home, "memory", "MEMORY.md"), indexOf(8179));
      const staging = prepareStaging(home, "bot-1", [], join(home, ".staging"));
      const seen: string[] = [];
      const prompts: string[] = [];
      const agent = {
        run: async (text: string) => {
          seen.push("run");
          writeFileSync(join(staging.memoryDir, "MEMORY.md"), indexOf(sizes[prompts.length]));
          prompts.push(text);
          return { status: "idle", lastMessage: `reply ${prompts.length}` };
        },
        archive: async () => void seen.push("archive"),
      };
      const { paseo } = fakePaseo("prj-bot", seen, agent);
      const reply = await runDreamAgent(paseo, BOT_ID, home, staging.dir, "tidy", () => oversizePrompt(home, staging));
      assert.deepEqual(seen, calls);
      assert.equal(reply, `reply ${sizes.length}`);
      if (sizes.length > 1) assert.match(prompts[1], /8216 bytes and \d+ lines, against a cap of 8192 bytes/);
      const v = validateDream(home, staging);
      assert.equal("refused" in v ? v.refused : undefined, refused);
      cleanupStaging(staging.root);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test("a run refused for anything but MEMORY.md's size gets no follow-up turn", () => {
  const home = makeHome();
  try {
    const staging = prepareStaging(home, "bot-1", [], join(home, ".staging"));
    writeFileSync(join(staging.memoryDir, "MEMORY.md"), indexOf(8216));
    assert.ok(oversizePrompt(home, staging));
    // The live memory changed meanwhile: that refusal comes first, and the agent cannot fix it.
    writeFileSync(join(home, "memory", "hosts.md"), "# Hosts\n- Changed by a chat.\n");
    assert.equal(oversizePrompt(home, staging), null);
    cleanupStaging(staging.root);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

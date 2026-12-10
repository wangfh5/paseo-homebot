// node --test test/dream.test.mts
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  cleanupStaging,
  dreamPrompt,
  ensureTidyLog,
  extractNote,
  hashMemoryTree,
  prepareStaging,
  pruneSnapshots,
  readMemoryTree,
  restoreSnapshot,
  saveSnapshot,
  snapshotExists,
  snapshotPath,
  syncMemoryTree,
  validateDream,
} = await import("../server/dream.ts");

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

test("snapshots restore the entire memory/ directory atomically and support Undo-of-Undo + pruning", () => {
  const home = makeHome();
  try {
    const before = readMemoryTree(join(home, "memory"));
    const beforeHash = hashMemoryTree(join(home, "memory"));
    assert.equal(snapshotExists(home, "snap-1"), false);
    saveSnapshot(home, "snap-1", before);
    assert.equal(snapshotExists(home, "snap-1"), true);

    // Apply a multi-file consolidation
    const after = new Map(before);
    after.set("MEMORY.md", "# Memory\n- 2026-12-11 New fact.\n");
    after.set("hosts.md", "# Hosts\n- Rewritten wiki.\n");
    after.set("release.md", "# Release\n- Steps.\n");
    after.delete("old-notes.md");
    syncMemoryTree(home, after, before);
    assert.notEqual(hashMemoryTree(join(home, "memory")), beforeHash);

    assert.equal(existsSync(join(home, "memory", "release.md")), true);
    assert.equal(existsSync(join(home, "memory", "old-notes.md")), false);

    // Restore snap-1 (saving current state under snap-undo)
    const restored = restoreSnapshot(home, "snap-1", "snap-undo");
    assert.equal(hashMemoryTree(join(home, "memory")), beforeHash);
    assert.deepEqual(readMemoryTree(join(home, "memory")), before);
    assert.equal(existsSync(join(home, "memory", "release.md")), false);
    assert.equal(existsSync(join(home, "memory", "old-notes.md")), true);
    assert.ok(restored.files.some((f) => f.path === "release.md" && f.status === "removed"));
    assert.ok(restored.files.some((f) => f.path === "old-notes.md" && f.status === "added"));

    // Undo the Undo using snap-undo
    restoreSnapshot(home, "snap-undo", "snap-redo");
    assert.deepEqual(readMemoryTree(join(home, "memory")), after);

    // Prune snapshots keeping max 2 + pinned "snap-1"
    const now = Date.now() / 1000;
    utimesSync(snapshotPath(home, "snap-1"), now - 300, now - 300);
    utimesSync(snapshotPath(home, "snap-undo"), now - 200, now - 200);
    utimesSync(snapshotPath(home, "snap-redo"), now - 100, now - 100);
    saveSnapshot(home, "snap-4", after);
    utimesSync(snapshotPath(home, "snap-4"), now, now);

    pruneSnapshots(home, new Set(["snap-1"]), 2);
    assert.equal(existsSync(snapshotPath(home, "snap-4")), true);
    assert.equal(existsSync(snapshotPath(home, "snap-redo")), true);
    assert.equal(existsSync(snapshotPath(home, "snap-1")), true); // pinned
    assert.equal(existsSync(snapshotPath(home, "snap-undo")), false); // pruned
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

// node --test test/home.test.mts
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { test } from "node:test";

// home.ts imports its siblings without an extension (the daemon bundles it); resolve those to .ts here.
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
const { DEFAULT_CHANNEL_ARCHIVE_HOURS, channelArchiveHours, newMarker, seedHome } = await import("../server/home.ts");

const tmpHome = () => mkdtempSync(join(tmpdir(), "homebot-home-"));
const linkOf = (path: string) => (lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null);

test("a new home gets AGENTS.md and .claude/skills as links into the shared layout", () => {
  const home = tmpHome();
  try {
    seedHome(home, newMarker("Atlas"), true, {});
    assert.equal(linkOf(join(home, "AGENTS.md")), "SOUL.md");
    assert.match(readFileSync(join(home, "AGENTS.md"), "utf8"), /^# Atlas/);
    assert.ok(lstatSync(join(home, ".agents/skills")).isDirectory());
    assert.equal(linkOf(join(home, ".claude/skills")), "../.agents/skills");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("adopt moves an existing .claude/skills folder to .agents/skills, and undo moves it back", () => {
  const home = tmpHome();
  try {
    mkdirSync(join(home, ".claude/skills/news"), { recursive: true });
    writeFileSync(join(home, ".claude/skills/news/SKILL.md"), "x");
    writeFileSync(join(home, "SOUL.md"), "# Mine\n");
    const undo = seedHome(home, newMarker("Atlas"), true, {});
    assert.equal(readFileSync(join(home, ".agents/skills/news/SKILL.md"), "utf8"), "x");
    assert.equal(readFileSync(join(home, ".claude/skills/news/SKILL.md"), "utf8"), "x");
    assert.equal(readFileSync(join(home, "AGENTS.md"), "utf8"), "# Mine\n");
    undo();
    assert.ok(!lstatSync(join(home, ".claude/skills")).isSymbolicLink());
    assert.equal(readFileSync(join(home, ".claude/skills/news/SKILL.md"), "utf8"), "x");
    assert.ok(!existsSync(join(home, ".agents")) && !existsSync(join(home, "AGENTS.md")));
    assert.equal(readFileSync(join(home, "SOUL.md"), "utf8"), "# Mine\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an existing AGENTS.md or .agents/skills is left alone", () => {
  const home = tmpHome();
  try {
    writeFileSync(join(home, "AGENTS.md"), "own\n");
    mkdirSync(join(home, ".agents/skills"), { recursive: true });
    mkdirSync(join(home, ".claude/skills"), { recursive: true });
    seedHome(home, newMarker("Atlas"), true, {});
    assert.equal(linkOf(join(home, "AGENTS.md")), null);
    assert.equal(readFileSync(join(home, "AGENTS.md"), "utf8"), "own\n");
    assert.equal(linkOf(join(home, ".claude/skills")), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("channelArchiveHours defaults to 72, supports positive hours and null/<=0 for off", () => {
  const base = newMarker("Atlas");
  assert.equal(channelArchiveHours(base), DEFAULT_CHANNEL_ARCHIVE_HOURS);
  assert.equal(channelArchiveHours({ ...base, channels: {} }), 72);
  assert.equal(channelArchiveHours({ ...base, channels: { archiveAfterHours: 12 } }), 12);
  assert.equal(channelArchiveHours({ ...base, channels: { archiveAfterHours: null } }), null);
  assert.equal(channelArchiveHours({ ...base, channels: { archiveAfterHours: 0 } }), null);
  assert.equal(channelArchiveHours({ ...base, channels: { archiveAfterHours: -5 } }), null);
});

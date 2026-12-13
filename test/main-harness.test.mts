// node --test test/main-harness.test.mts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { afterEach, test } from "node:test";

// Server files import siblings without an extension (the daemon bundles them); resolve those to .ts here.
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

const { newMarker, readMarker, writeMarker } = await import("../server/home.ts");
const { botMain, listProviderModes, setBotMain } = await import("../server/bots.ts");

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function bot(main: Record<string, string>) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "homebot-main-")));
  homes.push(home);
  writeMarker(home, newMarker("Paper", main));
  return home;
}

function daemon(home: string) {
  return {
    workspaces: { list: async () => ({ entries: [{ id: "w1", metadata: { homebot: { botId: "b1", home } } }], pageInfo: { nextCursor: null } }) },
    providers: {
      listModels: async (provider: string) => ({
        models: provider === "claude" ? [{ id: "opus", isDefault: true, thinkingOptions: [{ id: "medium" }] }] : [{ id: "gpt", isDefault: true }],
      }),
      snapshot: async () => ({ entries: [{ provider: "codex", defaultModeId: "auto-review" }] }),
      listModes: async (provider: string) => ({ modes: provider === "claude" ? [{ id: "default" }, { id: "auto" }, { id: "bypassPermissions" }] : provider === "codex" ? [{ id: "auto-review" }, { id: "full-access" }] : [] }),
    },
  } as never;
}

test("bot.main reports the stored mode, Claude's Auto when unset, and what it resolves to", async () => {
  const home = bot({ provider: "claude", model: "opus" });
  const main = await botMain(daemon(home), "b1");
  assert.deepEqual([main.modeId, main.resolvedMode, main.error], ["auto", "auto", null]);
  writeMarker(home, { ...readMarker(home)!, main: { provider: "codex" } });
  const codex = await botMain(daemon(home), "b1");
  assert.deepEqual([codex.modeId, codex.resolvedMode], [null, null]);
});

test("the main sheet's mode is written, null is the provider's default, omitted keeps it within a provider", async () => {
  const home = bot({ provider: "claude", modeId: "auto" });
  const paseo = daemon(home);
  await setBotMain(paseo, "b1", "claude", "opus", "medium", "bypassPermissions");
  assert.deepEqual(readMarker(home)!.main, { provider: "claude", model: "opus", modeId: "bypassPermissions", thinkingOptionId: "medium" });
  // Omitted (an older client): kept within the same provider.
  await setBotMain(paseo, "b1", "claude", "opus", null);
  assert.equal(readMarker(home)!.main.modeId, "bypassPermissions");
  await setBotMain(paseo, "b1", "claude", "opus", null, null);
  assert.equal(readMarker(home)!.main.modeId, "auto");
  await setBotMain(paseo, "b1", "codex", null, null, null);
  assert.deepEqual(readMarker(home)!.main, { provider: "codex" });
  await setBotMain(paseo, "b1", "codex", null, null, "full-access");
  assert.equal(readMarker(home)!.main.modeId, "full-access");
});

test("a mode the provider does not list is refused and homebot.json is left as it was", async () => {
  const home = bot({ provider: "claude", modeId: "auto" });
  const before = readFileSync(join(home, "homebot.json"), "utf8");
  await assert.rejects(setBotMain(daemon(home), "b1", "claude", null, null, "full-access"), /not a claude mode/);
  assert.equal(readFileSync(join(home, "homebot.json"), "utf8"), before);
});

test("a provider's modes flag the one Paseo starts it in, so an unset mode can be named", async () => {
  const modes = await listProviderModes(daemon(""), "codex");
  assert.deepEqual(modes.filter((m) => m.isDefault).map((m) => m.id), ["auto-review"]);
  assert.deepEqual((await listProviderModes(daemon(""), "claude")).filter((m) => m.isDefault), []);
});

test("the Mode select names an unset mode's effective default, in every sheet", async () => {
  const { DEFAULT_MODE, modeOptions } = await import("../client/mode-options.ts");
  const list = [
    { id: "accept-edits", label: "Accept edits", unattended: false },
    { id: "full-access", label: "Full access", unattended: true, isDefault: true },
  ];
  assert.deepEqual(modeOptions(list, null), [
    { value: DEFAULT_MODE, label: "Default (Full access)" },
    { value: "accept-edits", label: "Accept edits" },
    { value: "full-access", label: "Full access (unattended)" },
  ]);
  // A set mode has no Default entry; one the provider no longer lists is kept.
  assert.deepEqual(modeOptions(list, "accept-edits").map((o) => o.value), ["accept-edits", "full-access"]);
  assert.deepEqual(modeOptions(list, "gone").at(-1), { value: "gone", label: "gone" });
  // A host that flags no default (older Paseo) keeps the plain label.
  assert.equal(modeOptions([{ id: "a", label: "A", unattended: false }], null)[0].label, "Default");
});

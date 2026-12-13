// node --test test/profiles.test.mts
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { draftOfProfile, profileOf } from "../shared/schedule-edit.ts";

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

const { listProfiles } = await import("../server/bots.ts");

const agentProfiles = [
  { id: "p1", name: "Opus", color: "blue", provider: "claude", model: "claude-opus-5-5", modeId: "auto", thinkingOptionId: "medium", notes: "Default use." },
  { id: "p2", name: "Astra", icon: "hammer", color: "amber", provider: "codex", model: "gpt-6.3-astra", modeId: "full-access", thinkingOptionId: "medium", systemPrompt: "x" },
  { id: "p3", name: "Elsewhere", provider: "gemini", model: "g" },
  { id: "p4", name: "Plain", provider: "claude" },
];

function daemon() {
  return {
    config: { get: async () => ({ requestId: "r", config: { agentProfiles } }) },
    providers: {
      snapshot: async () => ({
        entries: [
          { provider: "claude", label: "Claude", status: "ready", defaultModeId: "default" },
          { provider: "codex", label: "Codex", status: "ready" },
          { provider: "gemini", label: "Gemini", status: "ready", enabled: false },
        ],
      }),
      listModels: async (provider: string) =>
        provider === "claude"
          ? { models: [{ id: "claude-opus-5-5", label: "Opus 5.5", isDefault: true, thinkingOptions: [{ id: "medium", label: "medium" }] }] }
          : { models: [], error: "codex is down" },
      listModes: async (provider: string) => ({ modes: provider === "claude" ? [{ id: "default", label: "Default" }, { id: "auto", label: "Auto mode" }] : [] }),
    },
  } as never;
}

test("profiles come from Paseo's config, only for available providers, summarised with Paseo's labels", async () => {
  const list = await listProfiles(daemon());
  assert.deepEqual(
    list.map((p) => [p.name, p.summary]),
    [
      ["Opus", "Claude · Opus 5.5 · Auto mode · Medium"],
      // A provider whose models fail to list still shows, its raw ids capitalised; so is a label that only repeats its id.
      ["Astra", "Codex · Gpt-6.3-astra · Full-access · Medium"],
      ["Plain", "Claude"],
    ],
  );
  assert.deepEqual(list[1], {
    id: "p2",
    name: "Astra",
    icon: "hammer",
    color: "amber",
    provider: "codex",
    model: "gpt-6.3-astra",
    thinking: "medium",
    modeId: "full-access",
    summary: "Codex · Gpt-6.3-astra · Full-access · Medium",
  });
  assert.equal(list[2].model, null);
});

test("picking a profile copies its four fields, and only an exact match names it", async () => {
  const list = await listProfiles(daemon());
  const opus = draftOfProfile(list[0]);
  assert.deepEqual(opus, { provider: "claude", model: "claude-opus-5-5", thinking: "medium", modeId: "auto" });
  assert.equal(profileOf(list, opus)?.name, "Opus");
  assert.equal(profileOf(list, { ...opus, thinking: "high" }), undefined);
  assert.equal(profileOf(list, { ...opus, modeId: null }), undefined);
  // A profile's unset fields match only unset fields (Paseo's defaults).
  assert.equal(profileOf(list, { provider: "claude", model: null, thinking: null, modeId: null })?.name, "Plain");
  assert.equal(profileOf(undefined, opus), undefined);
});

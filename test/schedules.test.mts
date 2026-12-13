// node --test test/schedules.test.mts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const { MODE_POLICY, botSchedules, decide, scheduleAction, scheduleRuns, describeCadence, followHarness, normalize, readStates, reconcile, setScheduleClient, setScheduleFollow, setScheduleHarness } = await import(
  "../server/schedules.ts"
);
type Harness = import("../server/schedules.ts").Harness;
type Schedule = import("../server/schedules.ts").Schedule;
type ProviderInfo = import("../server/schedules.ts").ProviderInfo;

const claudeInfo: ProviderInfo = {
  defaultModel: "opus",
  models: new Map([
    ["opus", { levels: ["low", "medium", "high"], defaultThinking: "medium" }],
    ["sonnet", { levels: ["low", "medium", "high"], defaultThinking: "high" }],
  ]),
  modes: ["default", "auto", "bypassPermissions"],
  defaultMode: "default",
  unattendedMode: "bypassPermissions",
};
const H = (provider: string, model: string | null, modeId: string | null, thinkingOptionId: string | null): Harness => ({ provider, model, modeId, thinkingOptionId });

test("normalize spells out the provider's and model's defaults", () => {
  assert.deepEqual(normalize(H("claude", null, null, null), claudeInfo), H("claude", "opus", "default", "medium"));
  assert.deepEqual(normalize(H("claude", "sonnet", "auto", null), claudeInfo), H("claude", "sonnet", "auto", "high"));
  const noModes = { ...claudeInfo, modes: [], defaultMode: "x", models: new Map([["m", { levels: [], defaultThinking: null }]]), defaultModel: "m" };
  assert.deepEqual(normalize(H("pi", null, "auto", "high"), noModes), H("pi", "m", null, null));
});

test("a schedule seen first follows only when it already runs like the main chat", () => {
  const main = H("claude", "opus", "auto", "medium");
  // Unset thinking equals the model's default.
  assert.deepEqual(decide(H("claude", "opus", "auto", null), H("claude", "opus", "auto", "medium"), undefined, false, main), { kind: "adopt", follow: true });
  assert.deepEqual(decide(H("codex", "gpt", "full", "medium"), H("codex", "gpt", "full", "medium"), undefined, false, main), { kind: "adopt", follow: false });
  // The main harness cannot be resolved: decide later.
  assert.deepEqual(decide(main, main, undefined, false, null), { kind: "wait" });
  // Listed as custom in homebot.json: kept, even when never seen.
  assert.deepEqual(decide(main, main, undefined, true, main), { kind: "keep" });
});

test("a followed schedule takes a new main harness, but one edited elsewhere turns custom", () => {
  const applied = H("claude", "opus", "auto", "medium");
  const next = H("antigravity", "neon", "full-access", "high");
  assert.deepEqual(decide(applied, applied, { applied }, false, next), { kind: "write", harness: next });
  assert.deepEqual(decide(applied, applied, { applied }, false, applied), { kind: "keep" });
  const edited = H("claude", "opus", "bypassPermissions", "medium");
  assert.deepEqual(decide(edited, edited, { applied }, false, next), { kind: "flip" });
});

test("the mode policy picks the main chat's mode or the provider's unattended one", () => {
  assert.equal(MODE_POLICY, "unattended");
  const main = H("claude", "opus", "auto", "medium");
  assert.deepEqual(followHarness(main, claudeInfo, "main"), main);
  assert.deepEqual(followHarness(main, claudeInfo, "unattended"), { ...main, modeId: "bypassPermissions" });
  assert.deepEqual(followHarness(main, { ...claudeInfo, unattendedMode: null }, "unattended"), main);
});

test("cadences read as words", () => {
  const cron = (expression: string, timezone?: string) => describeCadence({ type: "cron", expression, timezone }, "Asia/Tokyo");
  assert.equal(cron("0 8 * * *", "Asia/Tokyo"), "Daily at 08:00");
  assert.equal(cron("0 9 * * 1-5"), "Weekdays at 09:00");
  assert.equal(cron("15 1,7,13,19 * * *"), "Daily at 01:15, 07:15, 13:15, 19:15");
  assert.equal(cron("30 6 13 12 *"), "Dec 13 at 06:30");
  assert.equal(cron("0 8 * * 1,3"), "Mon, Wed at 08:00");
  assert.equal(cron("5 * * * *"), "Hourly at :05");
  assert.equal(cron("*/10 * * * *", "UTC"), "Every 10 min (UTC)");
  assert.equal(cron("0 0 1 */2 *"), "cron 0 0 1 */2 *");
  assert.equal(describeCadence({ type: "every", everyMs: 30 * 60_000 }), "Every 30 min");
  assert.equal(describeCadence({ type: "every", everyMs: 2 * 3_600_000 }), "Every 2 hours");
  assert.equal(describeCadence({ type: "cron", expression: "*/1 * * * *" }, "UTC"), "Every minute");
  assert.equal(describeCadence({ type: "cron", expression: "*/15 * * * *" }, "UTC"), "Every 15 min");
});

// --- reconcile against a fake daemon

const homes: string[] = [];
afterEach(() => {
  setScheduleClient(null);
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function bot(main: Record<string, string>) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "homebot-sched-")));
  homes.push(home);
  writeMarker(home, newMarker("Arthur", main));
  return home;
}

let homeForBot = "";
const paseo = {
  workspaces: {
    list: async () => ({ entries: [{ id: "w1", metadata: { homebot: { botId: "b1", home: homeForBot } } }], pageInfo: { nextCursor: null } }),
  },
  providers: {
    listModels: async (provider: string) => ({
      models:
        provider === "claude"
          ? [
              { id: "opus", isDefault: true, thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }], defaultThinkingOptionId: "medium" },
              { id: "sonnet", thinkingOptions: [{ id: "low" }, { id: "high" }], defaultThinkingOptionId: "high" },
            ]
          : [{ id: "gpt", isDefault: true, thinkingOptions: [{ id: "low" }, { id: "medium" }], defaultThinkingOptionId: "low" }],
    }),
    listModes: async (provider: string) => ({ modes: provider === "claude" ? [{ id: "default" }, { id: "auto" }, { id: "bypassPermissions" }] : [{ id: "auto-review" }, { id: "full-access" }] }),
    snapshot: async () => ({
      entries: [
        { provider: "claude", defaultModeId: "default", modes: [{ id: "default" }, { id: "auto" }, { id: "bypassPermissions", isUnattended: true }] },
        { provider: "codex", defaultModeId: "auto-review", modes: [{ id: "auto-review" }, { id: "full-access", isUnattended: true }] },
      ],
    }),
  },
} as never;

let beforeInspect: ((id: string) => void | Promise<void>) | null = null;
function fakeDaemon(list: Schedule[]) {
  beforeInspect = null;
  const updates: Array<{ id: string; newAgentConfig: Record<string, string | null> }> = [];
  const client = {
    scheduleList: async () => ({ schedules: structuredClone(list), error: null }),
    scheduleUpdate: async (o: { id: string; newAgentConfig: Record<string, string | null> }) => {
      updates.push(o);
      const s = list.find((x) => x.id === o.id)!;
      if (s.target.type !== "new-agent") throw new Error("not new-agent");
      const config = { ...s.target.config } as Record<string, string>;
      for (const [k, v] of Object.entries(o.newAgentConfig)) {
        if (v === null) delete config[k];
        else config[k] = v;
      }
      s.target = { type: "new-agent", config: config as never };
      return { schedule: structuredClone(s), error: null };
    },
    schedulePause: async () => ({ schedule: null, error: "unused" }),
    scheduleResume: async () => ({ schedule: null, error: "unused" }),
    scheduleRunOnce: async (o: { id: string }) => {
      const s = list.find((x) => x.id === o.id)!;
      if (s.name === "refused") return { schedule: null, error: "schedule is busy" };
      s.runs = [...(s.runs ?? []), { agentId: null, status: "running" as const, startedAt: new Date().toISOString() }];
      return new Promise<never>(() => {}); // Paseo answers when the run ends
    },
    scheduleInspect: async (o: { id: string }) => {
      await beforeInspect?.(o.id);
      return { schedule: structuredClone(list.find((x) => x.id === o.id) ?? null), error: null };
    },
    close: () => {},
  };
  setScheduleClient(client);
  return updates;
}

const sched = (id: string, cwd: string, config: Record<string, string>): Schedule => ({
  id,
  name: id,
  cadence: { type: "cron", expression: "0 8 * * *" },
  target: { type: "new-agent", config: { cwd, provider: "claude", ...config } as never },
  status: "active",
  nextRunAt: null,
  lastRunAt: null,
});

test("rollout changes nothing; a main change reaches followed schedules; an outside edit turns custom", async () => {
  // The main chat: Claude's default model in Auto; schedules follow it in Claude's unattended mode (Bypass).
  const home = bot({ provider: "claude", modeId: "auto" });
  const other = bot({ provider: "claude" });
  const list = [
    sched("follow1", home, { model: "opus", modeId: "bypassPermissions", thinkingOptionId: "medium" }),
    sched("follow2", home, { model: "opus", modeId: "bypassPermissions" }),
    sched("auto1", home, { model: "opus", modeId: "auto", thinkingOptionId: "medium" }),
    sched("codex1", home, { provider: "codex", model: "gpt", modeId: "full-access", thinkingOptionId: "medium" }),
    sched("elsewhere", other, { model: "opus" }),
  ];
  const updates = fakeDaemon(list);

  const first = await reconcile(paseo, home);
  assert.deepEqual(updates, [], "adoption writes nothing to Paseo");
  assert.deepEqual(first.target, H("claude", "opus", "bypassPermissions", "medium"));
  assert.equal(first.targetUnattended, true);
  assert.deepEqual(
    first.rows.map((r) => [r.id, r.follow, r.note]),
    [
      ["follow1", true, null],
      ["follow2", true, null],
      ["auto1", false, "adopted"],
      ["codex1", false, "adopted"],
    ],
  );
  assert.deepEqual(readMarker(home)!.customSchedules, ["auto1", "codex1"]);
  assert.deepEqual(Object.keys(readStates(home)).sort(), ["auto1", "codex1", "follow1", "follow2"]);

  // The owner switches the main chat to Sonnet with high thinking.
  writeMarker(home, { ...readMarker(home)!, main: { provider: "claude", model: "sonnet", modeId: "auto", thinkingOptionId: "high" } });
  await reconcile(paseo, home);
  const sonnet = { provider: "claude", model: "sonnet", modeId: "bypassPermissions", thinkingOptionId: "high" };
  assert.deepEqual(
    updates.map((u) => [u.id, u.newAgentConfig]),
    [
      ["follow1", sonnet],
      ["follow2", sonnet],
    ],
  );

  // Someone edits follow2 in Paseo's schedule page; the next main change leaves it alone.
  const f2 = list[1].target as { config: Record<string, string> };
  f2.config.modeId = "auto";
  updates.length = 0;
  writeMarker(home, { ...readMarker(home)!, main: { provider: "claude", modeId: "auto" } });
  const after = await reconcile(paseo, home);
  assert.deepEqual(
    updates.map((u) => u.id),
    ["follow1"],
  );
  const row = after.rows.find((r) => r.id === "follow2")!;
  assert.equal(row.follow, false);
  assert.equal(row.note, "edited");
  assert.equal(row.harness.modeId, "auto");
  assert.deepEqual(readMarker(home)!.customSchedules, ["auto1", "codex1", "follow2"]);
});

test("Custom changes nothing by itself, a custom edit can change only the mode, and Follow re-applies the target", async () => {
  const home = bot({ provider: "claude", modeId: "auto" });
  homeForBot = home;
  const list = [sched("s1", home, { model: "opus", modeId: "bypassPermissions", thinkingOptionId: "medium" })];
  const updates = fakeDaemon(list);
  assert.equal((await reconcile(paseo, home)).rows[0].follow, true);

  let rows = (await setScheduleFollow(paseo, "b1", "s1", false)).rows;
  assert.deepEqual(updates, []);
  assert.deepEqual([rows[0].follow, rows[0].note], [false, "owner"]);

  rows = (await setScheduleHarness(paseo, "b1", "s1", { provider: "claude", model: "opus", thinking: "medium", modeId: "auto" })).rows;
  assert.deepEqual(updates.map((u) => u.newAgentConfig), [{ provider: "claude", model: "opus", modeId: "auto", thinkingOptionId: "medium" }]);
  assert.deepEqual([rows[0].follow, rows[0].harness.modeId], [false, "auto"]);
  // A later reconcile keeps the custom harness.
  await reconcile(paseo, home);
  assert.equal(updates.length, 1);

  rows = (await setScheduleFollow(paseo, "b1", "s1", true)).rows;
  assert.deepEqual(updates[1].newAgentConfig, { provider: "claude", model: "opus", modeId: "bypassPermissions", thinkingOptionId: "medium" });
  assert.deepEqual([rows[0].follow, rows[0].note], [true, null]);
  assert.equal(readMarker(home)!.customSchedules, undefined);
});

test("a provider without an unattended mode follows with the main chat's mode", async () => {
  const home = bot({ provider: "codex", modeId: "auto-review" });
  const noFlag = { ...paseo, providers: { ...(paseo as { providers: object }).providers, snapshot: async () => ({ entries: [{ provider: "codex", defaultModeId: "auto-review", modes: [{ id: "auto-review" }, { id: "full-access" }] }] }) } } as never;
  fakeDaemon([sched("c1", home, { provider: "codex", model: "gpt", modeId: "auto-review" })]);
  const { rows, target, targetUnattended } = await reconcile(noFlag, home);
  assert.deepEqual(target, H("codex", "gpt", "auto-review", "low"));
  assert.equal(targetUnattended, false);
  assert.equal(rows[0].follow, true);
});

test("a deleted schedule is forgotten, and other homebot.json keys survive", async () => {
  const home = bot({ provider: "claude" });
  const marker = readMarker(home)!;
  writeMarker(home, { ...marker, channels: { archiveAfterHours: 24 } });
  const list = [sched("gone", home, { provider: "codex", model: "gpt" })];
  fakeDaemon(list);
  await reconcile(paseo, home);
  assert.deepEqual(readMarker(home)!.customSchedules, ["gone"]);
  list.length = 0;
  await reconcile(paseo, home);
  const json = JSON.parse(readFileSync(join(home, "homebot.json"), "utf8"));
  assert.equal(json.customSchedules, undefined);
  assert.deepEqual(json.channels, { archiveAfterHours: 24 });
  assert.deepEqual(readStates(home), {});
});

test("an unresolvable main harness adopts nothing", async () => {
  const home = bot({ provider: "claude", model: "no-such-model" });
  const updates = fakeDaemon([sched("s1", home, { model: "opus" })]);
  const { rows, mainError } = await reconcile(paseo, home);
  assert.match(mainError!, /no-such-model/);
  assert.equal(rows[0].pending, true);
  assert.deepEqual(updates, []);
  assert.deepEqual(readStates(home), {});
});

test("an edit that lands while providers are looked up is not overwritten", async () => {
  const home = bot({ provider: "claude", modeId: "auto" });
  const list = [sched("s1", home, { model: "opus", modeId: "bypassPermissions", thinkingOptionId: "medium" })];
  const updates = fakeDaemon(list);
  await reconcile(paseo, home);
  writeMarker(home, { ...readMarker(home)!, main: { provider: "claude", model: "sonnet", modeId: "auto" } });
  beforeInspect = () => void ((list[0].target as { config: Record<string, string> }).config.modeId = "auto");
  const { rows } = await reconcile(paseo, home);
  assert.deepEqual(updates, []);
  assert.deepEqual([rows[0].follow, rows[0].note, rows[0].harness.modeId], [false, "edited", "auto"]);
});

test("a follower whose old provider is gone still takes the new target", async () => {
  const home = bot({ provider: "codex", model: "gpt" });
  const list = [sched("s1", home, { provider: "codex", model: "gpt", modeId: "full-access", thinkingOptionId: "low" })];
  const updates = fakeDaemon(list);
  assert.equal((await reconcile(paseo, home)).rows[0].follow, true);
  // "gone" is a provider this host no longer lists; the schedule is unchanged since Homebot wrote it.
  const s1 = list[0].target as { config: Record<string, string> };
  s1.config.provider = "gone";
  writeFileSync(join(home, ".homebot", "schedules.json"), JSON.stringify({ version: 1, schedules: { s1: { applied: H("gone", "gpt", "full-access", "low") } } }));
  const gone = { ...paseo, providers: { ...(paseo as { providers: Record<string, unknown> }).providers, listModels: async (p: string) => (p === "gone" ? { models: [] } : (paseo as { providers: { listModels: (p: string) => unknown } }).providers.listModels(p)) } } as never;
  await reconcile(gone, home);
  assert.deepEqual(updates.map((u) => u.newAgentConfig), [{ provider: "codex", model: "gpt", modeId: "full-access", thinkingOptionId: "low" }]);
});

test("a custom harness keeps Default model and thinking unset", async () => {
  const home = bot({ provider: "claude", modeId: "auto" });
  homeForBot = home;
  const updates = fakeDaemon([sched("s1", home, { provider: "codex", model: "gpt" })]);
  const { rows } = await setScheduleHarness(paseo, "b1", "s1", { provider: "claude", model: null, thinking: null, modeId: "auto" });
  assert.deepEqual(updates[0].newAgentConfig, { provider: "claude", model: null, modeId: "auto", thinkingOptionId: null });
  assert.deepEqual(rows[0].stored, H("claude", null, "auto", null));
  assert.deepEqual(rows[0].harness, H("claude", "opus", "auto", "medium"));
});

test("the panel list carries each schedule's latest runs, oldest first, matched by schedule id", async () => {
  const home = bot({ provider: "claude", modeId: "auto" });
  homeForBot = home;
  const run = (day: number, status: "running" | "succeeded" | "failed") => ({ agentId: `a${day}`, status, startedAt: `2026-12-0${day}T08:00:00.000Z` });
  const s1 = { ...sched("s1", home, {}), runs: [run(7, "running"), run(1, "succeeded"), run(2, "failed"), run(3, "succeeded"), run(4, "succeeded"), run(5, "succeeded"), run(6, "failed")] };
  const s2 = sched("s2", home, {});
  fakeDaemon([s1, s2]);
  const { rows } = await botSchedules(paseo, "b1");
  assert.deepEqual(rows[0].runs!.map((r) => `${r.agentId}:${r.status}`), ["a3:succeeded", "a4:succeeded", "a5:succeeded", "a6:failed", "a7:running"]);
  assert.deepEqual(rows[1].runs, []);
  // The background sync's list skips the extra inspect calls.
  assert.equal((await reconcile(paseo, home)).rows[0].runs, undefined);
});

test("Run now answers once the run has started, and still reports a refusal", async () => {
  const home = bot({ provider: "claude", modeId: "auto" });
  homeForBot = home;
  fakeDaemon([sched("s1", home, {}), { ...sched("s2", home, {}), name: "refused" }]);
  const { rows } = await scheduleAction(paseo, "b1", "s1", "run");
  assert.deepEqual(rows.find((r) => r.id === "s1")!.runs!.map((r) => r.status), ["running"]);
  await assert.rejects(scheduleAction(paseo, "b1", "s2", "run"), /busy/);
});

test("History lists every run of the bot's schedules, ended ones included, newest first, filtered and paged", async () => {
  const home = bot({ provider: "claude", modeId: "auto" });
  homeForBot = home;
  const r = (agentId: string, day: number, status: "running" | "succeeded" | "failed", extra: Record<string, string | null> = {}) => ({
    agentId,
    status,
    startedAt: `2026-12-0${day}T08:00:00.000Z`,
    endedAt: status === "running" ? null : `2026-12-0${day}T08:13:00.000Z`,
    ...extra,
  });
  fakeDaemon([
    { ...sched("daily", home, {}), runs: [r("d1", 1, "succeeded", { output: "\n\nNO_REPLY" }), r("d3", 3, "failed", { output: "partial", error: "Boom\nstack" }), r("d5", 5, "running")] },
    { ...sched("once", home, {}), status: "completed" as const, runs: [r("o2", 2, "succeeded", { output: "Checked.\nDetails" })] },
    sched("quiet", home, {}),
    { ...sched("elsewhere", "/elsewhere", {}), runs: [r("x4", 4, "succeeded")] },
  ]);
  const all = await scheduleRuns(paseo, "b1", null, 3);
  assert.deepEqual(all.runs.map((x) => x.agentId), ["d5", "d3", "o2"]);
  assert.equal(all.total, 4);
  assert.deepEqual(all.schedules.map((s) => s.id), ["daily", "once"]);
  assert.deepEqual(all.runs.map((x) => x.summary), [null, "Boom", "Checked."]);
  const once = await scheduleRuns(paseo, "b1", "once", 20);
  assert.deepEqual([once.runs.map((x) => x.agentId), once.total], [["o2"], 1]);
  assert.equal((await botSchedules(paseo, "b1")).runCount, 4);
});

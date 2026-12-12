// node --test test/orphans.test.mts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";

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

const { HOMEBOT_PARENT_KEY } = await import("../shared/rpc.ts");
const { newMarker, seedHome } = await import("../server/home.ts");
const {
  archiveOrphans,
  buildCleanupPrompt,
  checkOrphanSubagents,
  clearOrphans,
  currentOrphanPrompts,
  dismissOrphanPrompt,
  recordBotChild,
  restoreAndCleanupOrphans,
  setOrphanNotifications,
  watchOrphanPrompts,
} = await import("../server/orphans.ts");

interface MockAgent {
  id: string;
  title?: string | null;
  status: "initializing" | "idle" | "running" | "error" | "closed";
  workspaceId?: string | null;
  cwd: string;
  metadata: Record<string, unknown>;
  labels?: Record<string, string>;
  archivedAt?: string | null;
  background?: boolean;
  lastUserMessageAt?: string | null;
  backgroundWork?: { count: number } | null;
}

interface MockWorkspace {
  id: string;
  name: string;
  title?: string | null;
  archivingAt?: string | null;
}

function makeMockPaseo(options?: {
  agents?: MockAgent[];
  workspaces?: MockWorkspace[];
  failSetMetadataIds?: Set<string>;
  failArchiveIds?: Set<string>;
  failSendIds?: Set<string>;
}) {
  const agents = new Map<string, MockAgent>();
  for (const a of options?.agents ?? []) agents.set(a.id, a);
  const workspaces = options?.workspaces ?? [];
  const archivedCalls: string[] = [];
  const sentMessages: Array<{ id: string; text: string }> = [];
  const metadataPatches: Array<{ id: string; patch: Record<string, unknown> }> = [];

  const paseo = {
    agents: {
      list: async () => ({
        entries: [...agents.values()].filter((a) => !a.archivedAt && !a.background).map((agent) => ({ agent })),
        pageInfo: { nextCursor: null },
      }),
      ref: (id: string) => ({
        refresh: async () => {
          const agent = agents.get(id);
          return agent ? { agent } : null;
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          if (options?.failSetMetadataIds?.has(id)) throw new Error("setMetadata unsupported");
          metadataPatches.push({ id, patch });
          const agent = agents.get(id);
          if (agent) agent.metadata = { ...agent.metadata, ...patch };
        },
        archive: async () => {
          if (options?.failArchiveIds?.has(id)) throw new Error("archive failed");
          archivedCalls.push(id);
          const agent = agents.get(id);
          if (agent) agent.archivedAt = new Date().toISOString();
          return { archivedAt: new Date().toISOString() };
        },
        send: async (text: string) => {
          if (options?.failSendIds?.has(id)) throw new Error("session unavailable");
          sentMessages.push({ id, text });
          const agent = agents.get(id);
          if (agent) agent.archivedAt = null;
        },
      }),
    },
    workspaces: {
      list: async () => ({
        entries: workspaces,
        pageInfo: { nextCursor: null },
      }),
    },
  };

  return { paseo: paseo as any, agents, archivedCalls, sentMessages, metadataPatches };
}

function makeSubscriber() {
  const controller = new AbortController();
  const events: Array<{ prompts: any[] }> = [];
  watchOrphanPrompts({} as Record<string, never>, {
    paseo: {} as any,
    signal: controller.signal,
    push: async (event) => {
      events.push(event);
    },
  });
  return { events, abort: () => controller.abort() };
}

beforeEach(() => {
  clearOrphans();
  setOrphanNotifications(null);
});

test("recordBotChild persists durable homebotParent metadata for bot chat children and ignores non-bot/scheduled/background", async () => {
  const botMeta = { homebot: { botId: "b1", home: "/tmp/bot", role: "main" } };
  const scheduledMeta = { homebot: { botId: "b1", home: "/tmp/bot", role: "scheduled" } };
  const { paseo, agents, metadataPatches } = makeMockPaseo({
    agents: [
      { id: "bot-main", status: "idle", cwd: "/tmp/bot", metadata: botMeta },
      { id: "bot-sched", status: "idle", cwd: "/tmp/bot", metadata: scheduledMeta },
      { id: "regular-chat", status: "idle", cwd: "/tmp/proj", metadata: {} },
      { id: "child-ok", status: "running", cwd: "/tmp/proj", metadata: {} },
      { id: "child-from-sched", status: "running", cwd: "/tmp/proj", metadata: {} },
      { id: "child-from-regular", status: "running", cwd: "/tmp/proj", metadata: {} },
      { id: "child-bg", status: "running", cwd: "/tmp/proj", metadata: {}, background: true },
    ],
  });

  assert.equal(await recordBotChild(paseo, { id: "child-ok", parentAgentId: "bot-main", background: false }), true);
  assert.equal(await recordBotChild(paseo, { id: "child-from-sched", parentAgentId: "bot-sched", background: false }), false);
  assert.equal(await recordBotChild(paseo, { id: "child-from-regular", parentAgentId: "regular-chat", background: false }), false);
  assert.equal(await recordBotChild(paseo, { id: "child-bg", parentAgentId: "bot-main", background: true }), false);
  assert.equal(await recordBotChild(paseo, { id: "child-ok", parentAgentId: null, background: false }), false);

  assert.equal(metadataPatches.length, 1);
  assert.deepEqual(agents.get("child-ok")!.metadata[HOMEBOT_PARENT_KEY], { parentAgentId: "bot-main", botId: "b1" });
});

test("checkOrphanSubagents detects detached cross-workspace subagents after paseo.parent-agent-id is stripped", async () => {
  const home = mkdtempSync(join(tmpdir(), "homebot-orphans-"));
  try {
    const marker = newMarker("Arthur");
    seedHome(home, marker, true, {});
    const hb = { botId: marker.id, home, role: "main" as const };

    const { paseo, agents } = makeMockPaseo({
      agents: [
        { id: "bot-main", title: "Arthur · 12-12", status: "idle", cwd: home, metadata: { homebot: hb } },
        // Detached cross-workspace child: paseo.parent-agent-id was stripped by Paseo on parent archive!
        {
          id: "sub-1",
          title: "Fix sidebar badge",
          status: "idle",
          workspaceId: "ws-plugin",
          cwd: "/Users/wangfh/Sync/infra/paseo-homebot",
          metadata: {},
          labels: {},
          lastUserMessageAt: null,
        },
        // Detached cross-workspace child that is running AND human-replied
        {
          id: "sub-2",
          title: "Investigate test flake",
          status: "running",
          workspaceId: "ws-plugin",
          cwd: "/Users/wangfh/Sync/infra/paseo-homebot",
          metadata: {},
          labels: {},
          lastUserMessageAt: "2026-12-12T12:00:00Z",
        },
        // Pre-plugin legacy child that still has paseo.parent-agent-id label
        {
          id: "sub-legacy",
          title: "Legacy worker",
          status: "idle",
          workspaceId: null,
          cwd: "/tmp/other-repo",
          metadata: {},
          labels: { "paseo.parent-agent-id": "bot-main" },
          lastUserMessageAt: null,
        },
        // Same-workspace child already archived by cascadeArchiveChildren
        {
          id: "sub-archived",
          title: "Same-ws worker",
          status: "idle",
          cwd: home,
          metadata: { [HOMEBOT_PARENT_KEY]: { parentAgentId: "bot-main", botId: marker.id } },
          archivedAt: "2026-12-12T12:05:00Z",
        },
      ],
      workspaces: [{ id: "ws-plugin", name: "paseo-homebot", title: "paseo-homebot" }],
    });

    // Record lineage at creation time (before archive strips labels)
    await recordBotChild(paseo, { id: "sub-1", parentAgentId: "bot-main", background: false });
    await recordBotChild(paseo, { id: "sub-2", parentAgentId: "bot-main", background: false });
    // Simulate daemon restart clearing in-memory map? Even with durable metadata alone it works:
    // Verify metadata survived on sub-1 and sub-2 even with empty labels.
    assert.deepEqual(agents.get("sub-1")!.metadata[HOMEBOT_PARENT_KEY], { parentAgentId: "bot-main", botId: marker.id });

    const sub = makeSubscriber();
    const prompt = await checkOrphanSubagents(paseo, { id: "bot-main", title: "Arthur · 12-12", background: false }, hb);

    assert.ok(prompt);
    assert.equal(prompt.botName, "Arthur");
    assert.equal(prompt.archivedAgentId, "bot-main");
    assert.equal(prompt.subagents.length, 3);

    const s1 = prompt.subagents.find((s) => s.id === "sub-1")!;
    assert.equal(s1.workspaceName, "paseo-homebot");
    assert.equal(s1.running, false);
    assert.equal(s1.humanTouched, false);

    const s2 = prompt.subagents.find((s) => s.id === "sub-2")!;
    assert.equal(s2.running, true);
    assert.equal(s2.humanTouched, true);

    const sLegacy = prompt.subagents.find((s) => s.id === "sub-legacy")!;
    assert.equal(sLegacy.workspaceName, "other-repo");

    // Subscriber received initial empty snapshot + broadcast with new prompt
    assert.equal(sub.events.length, 2);
    assert.equal(sub.events[0]!.prompts.length, 0);
    assert.equal(sub.events[1]!.prompts.length, 1);
    sub.abort();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("in-memory lineage fallback still detects orphans when setMetadata fails on creation", async () => {
  const hb = { botId: "b1", home: "/nonexistent-bot-home", role: "side" as const };
  const { paseo } = makeMockPaseo({
    agents: [
      { id: "bot-side", title: "Side chat", status: "idle", cwd: "/tmp/bot", metadata: { homebot: hb } },
      { id: "sub-mem", title: "Cross-ws worker", status: "idle", cwd: "/tmp/proj", metadata: {}, labels: {} },
    ],
    failSetMetadataIds: new Set(["sub-mem"]),
  });

  await recordBotChild(paseo, { id: "sub-mem", parentAgentId: "bot-side", background: false });
  const prompt = await checkOrphanSubagents(paseo, { id: "bot-side", title: "Side chat", background: false }, hb);
  assert.ok(prompt);
  assert.deepEqual(
    prompt.subagents.map((s) => s.id),
    ["sub-mem"],
  );
});

test("silent no-op when no active subagents remain or when archived agent is scheduled", async () => {
  const hbMain = { botId: "b1", home: "/tmp/bot", role: "main" as const };
  const hbSched = { botId: "b1", home: "/tmp/bot", role: "scheduled" as const };
  const sentNotifications: unknown[] = [];
  setOrphanNotifications({
    send: async (input) => {
      sentNotifications.push(input);
      return { status: "sent" } as any;
    },
  });

  const { paseo } = makeMockPaseo({
    agents: [
      { id: "bot-main", status: "idle", cwd: "/tmp/bot", metadata: { homebot: hbMain } },
      {
        id: "done-sub",
        status: "idle",
        cwd: "/tmp/proj",
        metadata: { [HOMEBOT_PARENT_KEY]: { parentAgentId: "bot-main", botId: "b1" } },
        archivedAt: "2026-12-12T10:00:00Z",
      },
      {
        id: "sched-child",
        status: "idle",
        cwd: "/tmp/proj",
        metadata: { [HOMEBOT_PARENT_KEY]: { parentAgentId: "bot-sched", botId: "b1" } },
      },
    ],
  });

  const sub = makeSubscriber();
  assert.equal(await checkOrphanSubagents(paseo, { id: "bot-main", title: "Arthur", background: false }, hbMain), null);
  assert.equal(await checkOrphanSubagents(paseo, { id: "bot-sched", title: "Daily", background: false }, hbSched), null);
  assert.equal(currentOrphanPrompts().length, 0);
  assert.equal(sub.events.length, 1); // only initial snapshot
  assert.equal(sentNotifications.length, 0);
  sub.abort();
});

test("archiveOrphans supports subset archiving, skips already-archived, retains failures, and syncs across clients", async () => {
  const hb = { botId: "b1", home: "/tmp/bot", role: "main" as const };
  const { paseo, agents, archivedCalls } = makeMockPaseo({
    agents: [
      { id: "bot-main", title: "Arthur · 12-12", status: "idle", cwd: "/tmp/bot", metadata: { homebot: hb } },
      { id: "s1", title: "Idle worker", status: "idle", cwd: "/tmp/p", metadata: { [HOMEBOT_PARENT_KEY]: { parentAgentId: "bot-main", botId: "b1" } }, lastUserMessageAt: null },
      { id: "s2", title: "Running worker", status: "running", cwd: "/tmp/p", metadata: { [HOMEBOT_PARENT_KEY]: { parentAgentId: "bot-main", botId: "b1" } }, lastUserMessageAt: null },
    ],
  });

  const clientA = makeSubscriber();
  const clientB = makeSubscriber();

  const prompt = await checkOrphanSubagents(paseo, { id: "bot-main", title: "Arthur · 12-12", background: false }, hb);
  assert.ok(prompt);
  assert.equal(clientA.events.at(-1)!.prompts.length, 1);
  assert.equal(clientB.events.at(-1)!.prompts.length, 1);

  // Archive only idle subset (s1); s2 stays untouched and both clients clear the modal
  const res = await archiveOrphans(paseo, prompt.id, ["s1"]);
  assert.deepEqual(res, { archived: 1, skipped: 0, failed: [] });
  assert.deepEqual(archivedCalls, ["s1"]);
  assert.ok(agents.get("s1")!.archivedAt);
  assert.equal(agents.get("s2")!.archivedAt, undefined);
  assert.equal(clientA.events.at(-1)!.prompts.length, 0);
  assert.equal(clientB.events.at(-1)!.prompts.length, 0);

  // Partial failure retains only the failed subagent in the prompt
  const { paseo: paseo2 } = makeMockPaseo({
    agents: [
      { id: "bot-2", title: "Arthur 2", status: "idle", cwd: "/tmp/bot", metadata: { homebot: hb } },
      { id: "ok-sub", title: "OK", status: "idle", cwd: "/tmp/p", metadata: { [HOMEBOT_PARENT_KEY]: { parentAgentId: "bot-2", botId: "b1" } } },
      { id: "bad-sub", title: "Bad", status: "idle", cwd: "/tmp/p", metadata: { [HOMEBOT_PARENT_KEY]: { parentAgentId: "bot-2", botId: "b1" } } },
    ],
    failArchiveIds: new Set(["bad-sub"]),
  });
  const p2 = await checkOrphanSubagents(paseo2, { id: "bot-2", title: "Arthur 2", background: false }, hb);
  assert.ok(p2);
  const res2 = await archiveOrphans(paseo2, p2.id);
  assert.equal(res2.archived, 1);
  assert.equal(res2.failed.length, 1);
  assert.equal(res2.failed[0]!.id, "bad-sub");
  assert.deepEqual(
    clientB.events.at(-1)!.prompts[0].subagents.map((s: any) => s.id),
    ["bad-sub"],
  );

  clientA.abort();
  clientB.abort();
});


test("restoreAndCleanupOrphans sends cleanup prompt to archived bot chat and clears across clients; failure keeps prompt", async () => {
  const hb = { botId: "b1", home: "/tmp/bot", role: "previous" as const };
  const { paseo, agents, sentMessages } = makeMockPaseo({
    agents: [
      { id: "bot-prev", title: "Arthur · 12-11", status: "idle", cwd: "/tmp/bot", metadata: { homebot: hb }, archivedAt: "2026-12-12T10:00:00Z" },
      { id: "sub-1", title: "Refactor tests", status: "idle", cwd: "/tmp/repo", metadata: { [HOMEBOT_PARENT_KEY]: { parentAgentId: "bot-prev", botId: "b1" } }, lastUserMessageAt: null },
    ],
  });

  const clientA = makeSubscriber();
  const clientB = makeSubscriber();
  const prompt = await checkOrphanSubagents(paseo, { id: "bot-prev", title: "Arthur · 12-11", background: false }, hb);
  assert.ok(prompt);

  const expectedText = buildCleanupPrompt(prompt);
  assert.match(expectedText, /Refactor tests/);
  assert.match(expectedText, /clean up the subagents and any temporary workspaces/);

  const res = await restoreAndCleanupOrphans(paseo, prompt.id);
  assert.deepEqual(res, { ok: true, agentId: "bot-prev" });
  // Background send runs immediately in microtask
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0]!.id, "bot-prev");
  assert.equal(sentMessages[0]!.text, expectedText);
  assert.equal(agents.get("bot-prev")!.archivedAt, null);
  assert.equal(clientA.events.at(-1)!.prompts.length, 0);
  assert.equal(clientB.events.at(-1)!.prompts.length, 0);

  // If background send() fails, prompt is re-queued and broadcast so user can still archive or dismiss
  const { paseo: failingPaseo } = makeMockPaseo({
    agents: [
      { id: "bot-fail", title: "Arthur fail", status: "idle", cwd: "/tmp/bot", metadata: { homebot: hb }, archivedAt: "2026-12-12T10:00:00Z" },
      { id: "sub-x", title: "Worker X", status: "idle", cwd: "/tmp/repo", metadata: { [HOMEBOT_PARENT_KEY]: { parentAgentId: "bot-fail", botId: "b1" } } },
    ],
    failSendIds: new Set(["bot-fail"]),
  });
  const pFail = await checkOrphanSubagents(failingPaseo, { id: "bot-fail", title: "Arthur fail", background: false }, hb);
  assert.ok(pFail);
  assert.deepEqual(await restoreAndCleanupOrphans(failingPaseo, pFail.id), { ok: true, agentId: "bot-fail" });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(currentOrphanPrompts().length, 1);

  clientA.abort();
  clientB.abort();
});


test("dismissOrphanPrompt clears prompt across all clients without archiving subagents, and fallback notification fires only with 0 subscribers", async () => {
  const hb = { botId: "b1", home: "/tmp/bot", role: "side" as const };
  const sentNotifications: Array<{ title: string; body: string }> = [];
  setOrphanNotifications({
    send: async (input) => {
      sentNotifications.push({ title: input.title, body: input.body });
      return { status: "sent" } as any;
    },
  });

  const { paseo, archivedCalls } = makeMockPaseo({
    agents: [
      { id: "bot-side", title: "Scratch chat", status: "idle", cwd: "/tmp/bot", metadata: { homebot: hb } },
      { id: "sub-1", title: "Sub A", status: "idle", cwd: "/tmp/repo", metadata: { [HOMEBOT_PARENT_KEY]: { parentAgentId: "bot-side", botId: "b1" } } },
    ],
  });

  // 0 subscribers -> fallback notification sent, prompt still stored for when a client connects
  const prompt = await checkOrphanSubagents(paseo, { id: "bot-side", title: "Scratch chat", background: false }, hb);
  assert.ok(prompt);
  assert.equal(sentNotifications.length, 1);
  assert.match(sentNotifications[0]!.body, /1 subagent still active/);

  // Two clients connect later and immediately get the pending prompt
  const clientA = makeSubscriber();
  const clientB = makeSubscriber();
  assert.equal(clientA.events[0]!.prompts.length, 1);
  assert.equal(clientB.events[0]!.prompts.length, 1);

  // Dismissing clears both clients and archives nothing
  assert.deepEqual(dismissOrphanPrompt(prompt.id), { ok: true });
  assert.equal(archivedCalls.length, 0);
  assert.equal(clientA.events.at(-1)!.prompts.length, 0);
  assert.equal(clientB.events.at(-1)!.prompts.length, 0);

  clientA.abort();
  clientB.abort();
});

test("same-workspace subagents are ignored by recordBotChild and checkOrphanSubagents", async () => {
  const hb = { botId: "b1", home: "/tmp/bot", role: "side" as const };
  const { paseo, metadataPatches } = makeMockPaseo({
    agents: [
      { id: "bot-side", title: "Slack thread", status: "idle", workspaceId: "ws-bot", cwd: "/tmp/bot", metadata: { homebot: hb } },
      {
        id: "same-ws-child",
        title: "Astra hello",
        status: "idle",
        workspaceId: "ws-bot",
        cwd: "/tmp/bot",
        metadata: {},
        labels: { "paseo.parent-agent-id": "bot-side" },
      },
      {
        id: "cross-ws-child",
        title: "Repo worker",
        status: "idle",
        workspaceId: "ws-proj",
        cwd: "/tmp/proj",
        metadata: {},
        labels: { "paseo.parent-agent-id": "bot-side" },
      },
    ],
  });

  // recordBotChild skips same-workspace children, records cross-workspace children
  assert.equal(
    await recordBotChild(paseo, { id: "same-ws-child", parentAgentId: "bot-side", background: false, workspaceId: "ws-bot" }),
    false,
  );
  assert.equal(
    await recordBotChild(paseo, { id: "cross-ws-child", parentAgentId: "bot-side", background: false, workspaceId: "ws-proj" }),
    true,
  );
  assert.equal(metadataPatches.length, 1);

  // Even if Paseo hasn't finished cascade-archiving same-ws-child yet, checkOrphanSubagents ignores it
  const prompt = await checkOrphanSubagents(
    paseo,
    { id: "bot-side", title: "Slack thread", background: false, workspaceId: "ws-bot" },
    hb,
  );
  assert.ok(prompt);
  assert.deepEqual(
    prompt.subagents.map((s: any) => s.id),
    ["cross-ws-child"],
  );
});

import {
  type AgentRef,
  type PluginHostProps,
  type PluginWorkspacePanelProps,
  useAgent,
  useAgents,
  usePaseo,
  useRpc,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { type TidyStatus, botMetaOf, botNewMainRpc, botRetireRpc, tidyNowRpc, tidySetRpc, tidyStatusRpc, tidyUndoRpc } from "../shared/rpc";

const ROLES = ["main", "side"] as const;

function makeStyles(theme: PluginHostProps["theme"], compact: boolean) {
  const c = theme.colors;
  return {
    root: { flex: 1, backgroundColor: c.surface0 },
    // The panel lives in the narrow right-hand Explorer, so everything stacks in one column.
    body: { padding: compact ? 12 : 16, gap: 16 },
    column: { gap: 8 },
    heading: { color: c.foreground, fontSize: 16, fontWeight: "600" as const },
    label: { color: c.foregroundMuted, fontSize: 12, marginTop: 8 },
    text: { color: c.foreground, fontSize: 14 },
    muted: { color: c.foregroundMuted, fontSize: 13 },
    row: { paddingVertical: 6, paddingHorizontal: 8, borderRadius: 6, backgroundColor: c.surface1 },
    button: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 6, backgroundColor: c.accent, alignSelf: "flex-start" as const },
    buttonText: { color: c.accentForeground, fontSize: 14 },
    danger: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 6, borderWidth: 1, borderColor: c.statusDanger, alignSelf: "flex-start" as const },
    dangerText: { color: c.statusDanger, fontSize: 14 },
    error: { color: c.statusDanger, fontSize: 13 },
  };
}
type MakeStyles = typeof makeStyles;
type Styles = ReturnType<MakeStyles>;

function AgentRow({ agentRef, styles, open }: { agentRef: AgentRef; styles: Styles; open?: (id: string) => void }) {
  const agent = useAgent(agentRef, (a) => ({ title: a.title ?? a.id, status: a.status, provider: a.provider }));
  if (!agent) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open ${agent.title}`}
      disabled={!open}
      onPress={() => open?.(agentRef.id)}
      style={styles.row}
    >
      <Text style={styles.text}>{agent.title}</Text>
      <Text style={styles.muted}>
        {agent.provider} · {agent.status}
      </Text>
    </Pressable>
  );
}

const RUNS = 5;

/** Schedule runs end archived, and the client agent store holds no archived agents, so ask the host. */
function RecentRuns({ botId, styles, open }: { botId: string; styles: Styles; open?: (id: string) => void }) {
  const paseo = usePaseo();
  const runs = useQuery({
    queryKey: ["homebot.runs", botId],
    queryFn: async () => {
      const { entries } = await paseo.agents.list({
        filter: { includeArchived: true },
        sort: [{ key: "created_at", direction: "desc" }],
        page: { limit: 200 },
      });
      return entries
        .map((e) => e.agent)
        .filter((a) => {
          const hb = botMetaOf(a.metadata);
          return hb?.botId === botId && hb.role === "scheduled";
        })
        .slice(0, RUNS);
    },
    refetchInterval: 15_000,
  });
  return (
    <View style={{ gap: 6 }}>
      <Text style={styles.label}>Recent scheduled runs</Text>
      {runs.data?.length ? (
        runs.data.map((a) => (
          <Pressable
            key={a.id}
            accessibilityRole="button"
            accessibilityLabel={`Open ${a.title ?? a.id}`}
            disabled={!open}
            onPress={() => open?.(a.id)}
            style={styles.row}
          >
            <Text style={styles.text}>{a.title ?? a.id}</Text>
            <Text style={styles.muted}>
              {new Date(a.createdAt).toLocaleString()} · {a.archivedAt ? "archived" : a.status}
            </Text>
          </Pressable>
        ))
      ) : (
        <Text style={styles.muted}>{runs.error ? String(runs.error.message) : "None yet"}</Text>
      )}
    </View>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function summaryLines(last: NonNullable<TidyStatus["last"]>) {
  return [
    ...last.learned.map((t) => `+ ${t}`),
    ...last.replaced.map((t) => `− ${t} (replaced)`),
    ...last.filed.map((f) => `→ ${plural(f.count, "line")} filed to memory/${f.topic}.md`),
    ...(last.moved ? [`→ ${plural(last.moved, "line")} moved to memory/archive.md`] : []),
    ...(last.merged ? [`${plural(last.merged, "repeated line")} merged`] : []),
    ...(last.dropped ? [`${plural(last.dropped, "secret-looking line")} left out`] : []),
  ];
}

/** Nightly memory tidy-up: its switch, Tidy now, what the last one changed, and Undo for each change. */
function MemoryTidy({ botId, styles }: { botId: string; styles: Styles }) {
  const status = useRpc(tidyStatusRpc);
  const query = useQuery({ queryKey: ["homebot.tidy", botId], queryFn: () => status({ botId }), refetchInterval: (q) => (q.state.data?.running ? 3_000 : 20_000) });
  const refetch = () => void query.refetch();
  const now = useMutation({ mutationFn: useRpc(tidyNowRpc), onSettled: refetch });
  const set = useMutation({ mutationFn: useRpc(tidySetRpc), onSettled: refetch });
  const undo = useMutation({ mutationFn: useRpc(tidyUndoRpc), onSettled: refetch });
  const [open, setOpen] = useState(false);
  const data = query.data;
  const error = query.error ?? now.error ?? set.error ?? undo.error;
  const run = data?.lastRun;
  const when = (at: number) => new Date(at).toLocaleString();
  return (
    <View style={{ gap: 6 }}>
      <Text style={styles.label}>Memory tidy-up</Text>
      {data ? (
        <>
          <Text style={styles.muted}>
            {data.running
              ? "Tidying now…"
              : run
                ? `Last run ${when(run.at)}${run.by === "now" ? " (Tidy now)" : ""}: ${run.error ? `failed, ${run.error}` : run.changed ? `${plural(run.chats, "chat")} read` : `nothing to change from ${plural(run.chats, "chat")}`}`
                : data.on
                  ? `Runs ${data.every === "week" ? "once a week" : "each night"} from 3 AM when there are new chats.`
                  : "Off"}
          </Text>
          {data.turnedOff ? <Text style={styles.error}>Turned off after repeated failures: {data.turnedOff}</Text> : null}
          {data.last ? (
            <View style={styles.row}>
              <Text style={styles.muted}>Last change, {when(data.last.at)}</Text>
              {summaryLines(data.last).map((line, i) => (
                <Text key={i} style={styles.text}>
                  {line}
                </Text>
              ))}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
            <Pressable accessibilityRole="button" disabled={data.running || now.isPending} onPress={() => now.mutate({ botId })} style={styles.button}>
              <Text style={styles.buttonText}>{data.running ? "Tidying…" : "Tidy now"}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" disabled={set.isPending} onPress={() => set.mutate({ botId, on: !data.on })} style={styles.button}>
              <Text style={styles.buttonText}>{data.on ? "Turn off" : "Turn on"}</Text>
            </Pressable>
            {data.on ? (
              <Pressable accessibilityRole="button" disabled={set.isPending} onPress={() => set.mutate({ botId, every: data.every === "week" ? "night" : "week" })} style={styles.button}>
                <Text style={styles.buttonText}>{data.every === "week" ? "Every night" : "Once a week"}</Text>
              </Pressable>
            ) : null}
            {data.history.length ? (
              <Pressable accessibilityRole="button" onPress={() => setOpen(!open)} style={styles.button}>
                <Text style={styles.buttonText}>{open ? "Hide history" : "History"}</Text>
              </Pressable>
            ) : null}
          </View>
          {open
            ? data.history.map((row) => (
                <View key={row.id} style={styles.row}>
                  <Text style={styles.muted}>
                    {when(row.at)} · {row.by === "undo" ? "Undo" : "Tidy-up"} · +{row.added.length} −{row.removed.length}
                    {row.undone ? " · undone" : ""}
                  </Text>
                  {row.added.map((l, i) => (
                    <Text key={`a${i}`} style={styles.text}>
                      + {l}
                    </Text>
                  ))}
                  {row.removed.map((l, i) => (
                    <Text key={`r${i}`} style={styles.muted}>
                      − {l}
                    </Text>
                  ))}
                  {row.undone ? null : (
                    <Pressable accessibilityRole="button" disabled={undo.isPending || data.running} onPress={() => undo.mutate({ botId, rowId: row.id })} style={[styles.danger, { marginTop: 6 }]}>
                      <Text style={styles.dangerText}>Undo</Text>
                    </Pressable>
                  )}
                </View>
              ))
            : null}
        </>
      ) : null}
      {error ? <Text style={styles.error}>{String(error.message ?? error)}</Text> : null}
    </View>
  );
}

export function BotPanel({ theme, layout, workspaceId, navigation }: PluginWorkspacePanelProps) {
  const styles = useMemo(() => makeStyles(theme, layout.compact), [theme, layout.compact]);
  const hb = useWorkspace(workspaceId, (ws) => botMetaOf(ws.metadata));
  const botId = hb?.botId ?? "";
  const groups = useAgents({
    where: (a) => botId !== "" && botMetaOf(a.metadata)?.botId === botId,
    orderBy: ["createdAt", "desc"],
    groupBy: (a) => botMetaOf(a.metadata)?.role ?? "side",
  });
  const newMain = useMutation({ mutationFn: useRpc(botNewMainRpc) });
  const retire = useMutation({ mutationFn: useRpc(botRetireRpc) });
  const [confirmRetire, setConfirmRetire] = useState(false);
  const layoutOf = useWorkspaceLayout(workspaceId);
  const [slackError, setSlackError] = useState("");
  // The Slack tab belongs to the separate homebot-channels plugin; homebot only knows its panel id.
  const openSlack = () => {
    setSlackError("");
    try {
      layoutOf.open({ panelId: "homebot-channels/slack" }, { placement: { type: "explorer" } });
    } catch {
      setSlackError("Slack needs the homebot-channels plugin on this host.");
    }
  };
  const open = navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined;

  if (!hb) {
    return (
      <View style={[styles.root, { padding: 24 }]}>
        <Text style={styles.muted}>This workspace is not a bot.</Text>
      </View>
    );
  }

  const error = newMain.error ?? retire.error;
  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.body}>
      <View style={styles.column}>
        {ROLES.map((role) => {
          const group = groups.find((g) => g.key === role);
          if (role !== "main" && !group?.items.length) return null;
          return (
            <View key={role} style={{ gap: 6 }}>
              <Text style={styles.label}>{role}</Text>
              {group?.items.length ? (
                group.items.map((ref) => <AgentRow key={ref.key} agentRef={ref} styles={styles} open={open} />)
              ) : (
                <Text style={styles.muted}>No main chat</Text>
              )}
            </View>
          );
        })}
        <RecentRuns botId={botId} styles={styles} open={open} />
        <MemoryTidy botId={botId} styles={styles} />
      </View>
      <View style={styles.column}>
        <Text style={styles.label}>Home</Text>
        <Text selectable style={styles.text}>
          {hb.home}
        </Text>
        <Text style={styles.label}>Actions</Text>
        <Pressable
          accessibilityRole="button"
          disabled={newMain.isPending}
          onPress={() => newMain.mutate({ botId })}
          style={styles.button}
        >
          <Text style={styles.buttonText}>New main chat</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={openSlack} style={styles.button}>
          <Text style={styles.buttonText}>Slack…</Text>
        </Pressable>
        {slackError ? <Text style={styles.error}>{slackError}</Text> : null}
        <Pressable
          accessibilityRole="button"
          disabled={retire.isPending}
          onPress={() => (confirmRetire ? retire.mutate({ botId }) : setConfirmRetire(true))}
          style={styles.danger}
        >
          <Text style={styles.dangerText}>{confirmRetire ? "Tap again to retire this bot" : "Retire bot"}</Text>
        </Pressable>
        {error ? <Text style={styles.error}>{String(error.message ?? error)}</Text> : null}
      </View>
    </ScrollView>
  );
}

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
import { botMetaOf, botNewMainRpc, botRetireRpc } from "../shared/rpc";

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

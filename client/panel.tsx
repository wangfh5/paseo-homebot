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
import {
  Icon,
  Modal,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type TidyStatus, botMetaOf, botNewMainRpc, botRetireRpc, tidyNowRpc, tidySetRpc, tidyStatusRpc, tidyUndoRpc } from "../shared/rpc";

/** Styles only for the few rows the settings kit has no component for: tappable list rows and change lines. */
function makeStyles(theme: PluginHostProps["theme"], compact: boolean) {
  const c = theme.colors;
  return {
    root: { flex: 1, backgroundColor: c.surface0 },
    body: { padding: compact ? 12 : 16 },
    row: { flexDirection: "row" as const, alignItems: "center" as const, gap: 10, paddingHorizontal: 16, paddingVertical: 12 },
    rowBody: { flex: 1, minWidth: 0, gap: 2 },
    stack: { paddingHorizontal: 16, paddingVertical: 12, gap: 6 },
    line: { flexDirection: "row" as const, alignItems: "flex-start" as const, gap: 8 },
    title: { color: c.foreground, fontSize: 14 },
    hint: { color: c.foregroundMuted, fontSize: 12 },
    error: { color: c.statusDanger, fontSize: 12 },
    muted: c.foregroundMuted,
    trailing: { flexDirection: "row" as const, alignItems: "center" as const, gap: 4 },
    danger: { color: c.statusDanger, fontSize: 14 },
  };
}
type Styles = ReturnType<typeof makeStyles>;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function ago(at: number | string) {
  const t = typeof at === "number" ? at : Date.parse(at);
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 172800) return "yesterday";
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** A quiet text action for a section header. */
function HeaderAction({ icon, label, onPress, disabled, styles }: { icon: string; label: string; onPress: () => void; disabled?: boolean; styles: Styles }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress} style={[styles.trailing, disabled && { opacity: 0.5 }]}>
      <Icon name={icon} size={14} color={styles.muted} />
      <Text style={styles.hint}>{label}</Text>
    </Pressable>
  );
}

/** A tappable list row inside a SettingsCard: title, muted hint, chevron. */
function LinkRow({ title, hint, onPress, styles }: { title: string; hint?: string; onPress?: () => void; styles: Styles }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Open ${title}`} disabled={!onPress} onPress={onPress} style={styles.row}>
      <View style={styles.rowBody}>
        <Text numberOfLines={1} style={styles.title}>
          {title}
        </Text>
        {hint ? <Text style={styles.hint}>{hint}</Text> : null}
      </View>
      {onPress ? <Icon name="ChevronRight" size={16} color={styles.muted} /> : null}
    </Pressable>
  );
}

function AgentRow({ agentRef, role, styles, open }: { agentRef: AgentRef; role: string; styles: Styles; open?: (id: string) => void }) {
  const agent = useAgent(agentRef, (a) => ({ title: a.title ?? a.id, status: a.status }));
  if (!agent) return null;
  return <LinkRow title={agent.title} hint={`${role} · ${cap(agent.status)}`} styles={styles} onPress={open && (() => open(agentRef.id))} />;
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
    <SettingsSection title="Scheduled runs">
      <SettingsCard>
        {runs.data?.length ? (
          runs.data.map((a) => (
            <LinkRow
              key={a.id}
              title={a.title ?? a.id}
              hint={a.archivedAt ? ago(a.createdAt) : `${ago(a.createdAt)} · ${cap(a.status)}`}
              styles={styles}
              onPress={open && (() => open(a.id))}
            />
          ))
        ) : (
          <View style={styles.stack}>
            <Text style={runs.error ? styles.error : styles.hint}>{runs.error ? String(runs.error.message) : "None yet"}</Text>
          </View>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

function summaryLines(last: NonNullable<TidyStatus["last"]>): [string, string][] {
  return [
    ...last.learned.map((t): [string, string] => ["Plus", t]),
    ...last.replaced.map((t): [string, string] => ["Minus", `${t} (replaced)`]),
    ...last.filed.map((f): [string, string] => ["ArrowRight", `${plural(f.count, "line")} filed to memory/${f.topic}.md`]),
    ...(last.moved ? [["ArrowRight", `${plural(last.moved, "line")} moved to memory/archive.md`] as [string, string]] : []),
    ...(last.merged ? [["Merge", `${plural(last.merged, "repeated line")} merged`] as [string, string]] : []),
    ...(last.dropped ? [["EyeOff", `${plural(last.dropped, "secret-looking line")} left out`] as [string, string]] : []),
  ];
}

function Line({ icon, text, styles }: { icon: string; text: string; styles: Styles }) {
  return (
    <View style={styles.line}>
      <View style={{ paddingTop: 2 }}>
        <Icon name={icon} size={14} color={styles.muted} />
      </View>
      <Text style={[styles.title, { flex: 1 }]}>{text}</Text>
    </View>
  );
}

/** Nightly memory tidy-up: its switch, Tidy now, what the last one changed, and Undo for each change. */
function MemoryTidy({ botId, styles }: { botId: string; styles: Styles }) {
  const status = useRpc(tidyStatusRpc);
  const query = useQuery({ queryKey: ["homebot.tidy", botId], queryFn: () => status({ botId }), refetchInterval: (q) => (q.state.data?.running ? 3_000 : 20_000) });
  const refetch = () => void query.refetch();
  const now = useMutation({ mutationFn: useRpc(tidyNowRpc), onSettled: refetch });
  const set = useMutation({ mutationFn: useRpc(tidySetRpc), onSettled: refetch });
  const undo = useMutation({ mutationFn: useRpc(tidyUndoRpc), onSettled: refetch });
  const [historyOpen, setHistoryOpen] = useState(false);
  const data = query.data;
  const error = query.error ?? now.error ?? set.error ?? undo.error;
  const run = data?.lastRun;
  const runText = data?.running
    ? "Tidying now…"
    : run
      ? `${ago(run.at)}${run.by === "now" ? " (Tidy now)" : ""} · ${run.error ? `failed, ${run.error}` : run.changed ? `${plural(run.chats, "chat")} read` : `nothing to change from ${plural(run.chats, "chat")}`}`
      : "Not run yet";
  return (
    <SettingsSection
      title="Memory tidy-up"
      trailing={data ? <HeaderAction icon="Sparkles" label={data.running ? "Tidying…" : "Tidy now"} disabled={data.running || now.isPending} onPress={() => now.mutate({ botId })} styles={styles} /> : null}
    >
      {data ? (
        <SettingsCard>
          <SettingsSwitch
            label="Tidy up automatically"
            hint={data.on ? "From 3 AM, when there are new chats" : "Off"}
            error={data.turnedOff ? `Turned off after repeated failures: ${data.turnedOff}` : null}
            value={data.on}
            disabled={set.isPending}
            onValueChange={(on) => set.mutate({ botId, on })}
          />
          {data.on ? (
            <SettingsSwitch
              label="Once a week"
              hint="Instead of each night"
              value={data.every === "week"}
              disabled={set.isPending}
              onValueChange={(weekly) => set.mutate({ botId, every: weekly ? "week" : "night" })}
            />
          ) : null}
          <SettingsRow label="Last run" hint={runText} />
          {data.last ? (
            <View style={styles.stack}>
              <Text style={styles.hint}>Last change, {ago(data.last.at)}</Text>
              {summaryLines(data.last).map(([icon, text], i) => (
                <Line key={i} icon={icon} text={text} styles={styles} />
              ))}
            </View>
          ) : null}
          {data.history.length ? <LinkRow title="History" hint={plural(data.history.length, "change")} styles={styles} onPress={() => setHistoryOpen(true)} /> : null}
        </SettingsCard>
      ) : null}
      {error ? <Text style={[styles.error, { marginTop: 8 }]}>{String(error.message ?? error)}</Text> : null}
      <Modal title="Memory history" icon={<Icon name="History" size={16} color={styles.title.color} />} open={historyOpen} onOpenChange={setHistoryOpen}>
        <Modal.Content>
          {data?.history.map((row) => (
            <SettingsCard key={row.id}>
              {row.undone ? (
                <SettingsRow label={row.by === "undo" ? "Undo" : "Tidy-up"} hint={`${ago(row.at)} · undone`} />
              ) : (
                <SettingsAction
                  label={row.by === "undo" ? "Undo" : "Tidy-up"}
                  hint={`${ago(row.at)} · +${row.added.length} −${row.removed.length}`}
                  actionLabel="Undo"
                  disabled={undo.isPending || data.running}
                  onPress={() => undo.mutate({ botId, rowId: row.id })}
                />
              )}
              {row.added.length || row.removed.length ? (
                <View style={styles.stack}>
                  {row.added.map((l, i) => (
                    <Line key={`a${i}`} icon="Plus" text={l.replace(/^- /, "")} styles={styles} />
                  ))}
                  {row.removed.map((l, i) => (
                    <Line key={`r${i}`} icon="Minus" text={l.replace(/^- /, "")} styles={styles} />
                  ))}
                </View>
              ) : null}
            </SettingsCard>
          ))}
        </Modal.Content>
      </Modal>
    </SettingsSection>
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
      <View style={[styles.root, { padding: 24, alignItems: "center", gap: 8 }]}>
        <Icon name="Bot" size={20} color={styles.muted} />
        <Text style={styles.hint}>This workspace is not a bot.</Text>
      </View>
    );
  }

  const main = groups.find((g) => g.key === "main")?.items ?? [];
  const side = groups.find((g) => g.key === "side")?.items ?? [];
  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.body}>
      <SettingsSection
        title="Chats"
        trailing={<HeaderAction icon="Plus" label="New main chat" disabled={newMain.isPending} onPress={() => newMain.mutate({ botId })} styles={styles} />}
      >
        <SettingsCard>
          {main.length ? (
            main.map((ref) => <AgentRow key={ref.key} agentRef={ref} role="Main" styles={styles} open={open} />)
          ) : (
            <View style={styles.stack}>
              <Text style={styles.hint}>No main chat</Text>
            </View>
          )}
          {side.map((ref) => (
            <AgentRow key={ref.key} agentRef={ref} role="Side" styles={styles} open={open} />
          ))}
        </SettingsCard>
        {newMain.error ? <Text style={[styles.error, { marginTop: 8 }]}>{String(newMain.error.message ?? newMain.error)}</Text> : null}
      </SettingsSection>
      <RecentRuns botId={botId} styles={styles} open={open} />
      <MemoryTidy botId={botId} styles={styles} />
      <SettingsSection title="Bot">
        <SettingsCard>
          <View style={styles.stack}>
            <Text style={styles.title}>Home</Text>
            <Text selectable style={styles.hint}>
              {hb.home}
            </Text>
          </View>
          <SettingsAction label="Slack" hint="The bot's Slack channel tab" error={slackError || null} actionLabel="Open" onPress={openSlack} />
        </SettingsCard>
      </SettingsSection>
      <SettingsCard>
        <Pressable
          accessibilityRole="button"
          disabled={retire.isPending}
          onPress={() => (confirmRetire ? retire.mutate({ botId }) : setConfirmRetire(true))}
          style={styles.row}
        >
          <View style={styles.rowBody}>
            <Text style={styles.danger}>{confirmRetire ? "Tap again to retire this bot" : "Retire bot"}</Text>
            <Text style={retire.error ? styles.error : styles.hint}>
              {retire.error ? String(retire.error.message ?? retire.error) : "Archives the workspace. The folder stays."}
            </Text>
          </View>
        </Pressable>
      </SettingsCard>
    </ScrollView>
  );
}

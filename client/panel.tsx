import {
  type AgentRef,
  type PluginHostProps,
  type PluginWorkspacePanelProps,
  useAgent,
  useAgents,
  useRpc,
  useSettings,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  ProviderIcon,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type DiffGroup, type DiffPair, diffCountsText, displayLine, groupMemoryDiff } from "../shared/memory-diff";
import {
  type TidyMove,
  type TidySignal,
  type TidyStatus,
  type TidyWarnings,
  botChannelsRpc,
  botMainRpc,
  botMetaOf,
  botNewMainRpc,
  botRetireRpc,
  type ScheduleHarness,
  type ScheduleRow,
  type ScheduleRun,
  botScheduleActionRpc,
  botScheduleRunsRpc,
  botScheduleFollowRpc,
  botScheduleHarnessRpc,
  botSchedulesRpc,
  botSetChannelsRpc,
  modesRpc,
  botSetMainRpc,
  tidyHistoryRpc,
  tidyNowRpc,
  tidyRestructureRpc,
  tidySetRpc,
  tidyStatusRpc,
  tidyUndoRpc,
} from "../shared/rpc";
import { type HarnessDraft, draftOf, planScheduleSave, profileOf } from "../shared/schedule-edit";
import { homebotPrefs } from "../shared/settings";
import { harnessLabel, useHarnesses, useHarnessRows, useProfiles } from "./harness";
import { ProfileIcon, useProfileRow } from "./profile";
import { DEFAULT_MODE, modeOptions } from "./mode-options";
import { ConfirmNewMain, showChat } from "./new-main";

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
    struck: { color: c.foregroundMuted, textDecorationLine: "line-through" as const },
    pill: { flexDirection: "row" as const, alignItems: "center" as const, gap: 4, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, borderWidth: 1, borderColor: c.border },
    segments: { flexDirection: "row" as const, marginHorizontal: 16, marginBottom: 12, borderWidth: 1, borderColor: c.border, borderRadius: 7, overflow: "hidden" as const },
    selected: c.surface2,
    pair: { borderLeftWidth: 2, borderLeftColor: c.border, paddingLeft: 10, gap: 4 },
    peek: { position: "absolute" as const, left: -2, bottom: "100%" as const, marginBottom: 2, zIndex: 1, color: c.surface0, backgroundColor: c.foreground, fontSize: 11, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, overflow: "hidden" as const },
    // Paseo's primary (default) button at its regular size.
    primary: { flexShrink: 0, minHeight: 32, paddingHorizontal: 16, borderRadius: 999, alignItems: "center" as const, justifyContent: "center" as const, backgroundColor: c.accent },
    primaryText: { color: c.accentForeground, fontSize: 14, fontWeight: "500" as const },
    tag: { flexShrink: 0, color: c.foregroundMuted, fontSize: 11, paddingHorizontal: 6, paddingVertical: 1, borderRadius: 4, borderWidth: 1, borderColor: c.border, overflow: "hidden" as const },
    sectionLabel: { color: c.foregroundMuted, fontSize: 11, fontWeight: "600" as const, textTransform: "uppercase" as const, letterSpacing: 0.4, marginTop: 4 },
    colors: c,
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

type AgentStatus = "initializing" | "idle" | "running" | "error" | "closed";
function dotColor(c: Styles["colors"], status: AgentStatus) {
  return status === "running" ? c.accent : status === "error" ? c.statusDanger : status === "initializing" ? c.statusWarning : c.foregroundMuted;
}

function Dot({ color }: { color: string }) {
  return <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />;
}

/**
 * A list row inside a SettingsCard: optional lead, title, muted hint, then a trailing element or a chevron.
 * Without `onPress` it is a plain View: on web a disabled Pressable is a disabled <button>, which swallows
 * clicks on a trailing button inside it (the New of "No main chat").
 */
function LinkRow({ title, hint, lead, trailing, onPress, styles, error }: { error?: boolean; title: string; hint?: string; lead?: ReactNode; trailing?: ReactNode; onPress?: () => void; styles: Styles }) {
  const content = (
    <>
      {lead}
      <View style={styles.rowBody}>
        <Text numberOfLines={1} style={styles.title}>
          {title}
        </Text>
        {hint ? <Text style={error ? styles.error : styles.hint}>{hint}</Text> : null}
      </View>
      {trailing ?? (onPress ? <Icon name="ChevronRight" size={16} color={styles.muted} /> : null)}
    </>
  );
  if (!onPress) return <View style={styles.row}>{content}</View>;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Open ${title}`} onPress={onPress} style={styles.row}>
      {content}
    </Pressable>
  );
}

function AgentRow({ agentRef, role, trailing, styles, open }: { agentRef: AgentRef; role: string; trailing?: ReactNode; styles: Styles; open?: (id: string) => void }) {
  const agent = useAgent(agentRef, (a) => ({ title: a.title ?? a.id, status: a.status }));
  if (!agent) return null;
  return (
    <LinkRow
      title={agent.title}
      hint={`${role} · ${cap(agent.status)}`}
      lead={<Dot color={dotColor(styles.colors, agent.status)} />}
      trailing={trailing}
      styles={styles}
      onPress={open && (() => open(agentRef.id))}
    />
  );
}

/** "New" next to the main chat: starts a fresh main chat; the old one is archived. */
function NewMainButton({ onPress, busy, styles }: { onPress: () => void; busy: boolean; styles: Styles }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="New main chat" disabled={busy} onPress={onPress} style={[styles.pill, busy && { opacity: 0.5 }]}>
      {busy ? null : <Icon name="Plus" size={12} color={styles.muted} />}
      <Text style={styles.hint}>{busy ? "Starting…" : "New"}</Text>
    </Pressable>
  );
}

/** "in 6h", "in 2d": how far off a run is. */
function until(at: string) {
  const s = (Date.parse(at) - Date.now()) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `in ${Math.round(s / 60)}m`;
  if (s < 86400) return `in ${Math.round(s / 3600)}h`;
  return `in ${Math.round(s / 86400)}d`;
}

/** A harness's modes with Paseo's unattended flag, cached per provider. */
function useModes(provider: string) {
  const listModes = useRpc(modesRpc);
  return useQuery({ queryKey: ["homebot.modes", provider], queryFn: () => listModes({ provider }), staleTime: 60_000, retry: false });
}

const schedulesKey = (botId: string) => ["homebot.schedules", botId];

const CUSTOM_WHY: Record<NonNullable<ScheduleRow["note"]>, string> = {
  adopted: "Own harness: it differed from the main chat when first seen.",
  edited: "Own harness: changed outside Homebot, so syncing stopped.",
  owner: "Own harness, set here.",
};

const RESULT = { succeeded: "ok", failed: "failed", running: "running" } as const;

/** "Dec 12 23:00": short enough to sit beside the run dots. */
function when(at: string) {
  const d = new Date(at);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** "36s", "13m", "1h 5m". */
function duration(from: string, to: string) {
  const s = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function runColor(c: Styles["colors"], status: ScheduleRun["status"]) {
  return status === "succeeded" ? c.statusSuccess : status === "failed" ? c.statusDanger : c.foregroundMuted;
}

/** A run as a small dot, display only: hovering or long-pressing shows its date and result in a tooltip above the dots. */
function RunDot({ run, onPeek, styles }: { run: ScheduleRun; onPeek: (run: ScheduleRun | null) => void; styles: Styles }) {
  return (
    <Pressable
      accessibilityLabel={`${when(run.startedAt)} · ${RESULT[run.status]}`}
      onHoverIn={() => onPeek(run)}
      onHoverOut={() => onPeek(null)}
      onLongPress={() => onPeek(run)}
      onPressOut={() => onPeek(null)}
      hitSlop={4}
      style={{ padding: 2 }}
    >
      <Dot color={runColor(styles.colors, run.status)} />
    </Pressable>
  );
}

/** A small icon button on a schedule row. */
function RowIcon({ icon, label, onPress, disabled, styles, text }: { icon: string; label: string; onPress: () => void; disabled?: boolean; styles: Styles; text?: string }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={[text ? styles.pill : { padding: 6, borderRadius: 6 }, disabled && { opacity: 0.5 }]}
    >
      <Icon name={icon} size={14} color={text ? styles.colors.foreground : styles.muted} />
      {text ? <Text style={[styles.hint, { color: styles.colors.foreground }]}>{text}</Text> : null}
    </Pressable>
  );
}

/** "Daily 08:00 · next in 21h", "Daily 08:00 · paused". */
function whenText(row: ScheduleRow) {
  const cadence = row.cadence.replace(/ at (?=\d)/, " ");
  if (row.status === "paused") return `${cadence} · paused`;
  return [cadence, row.nextRunAt ? `next ${until(row.nextRunAt)}` : null].filter(Boolean).join(" · ");
}

/**
 * One schedule: provider icon, name, when it runs, its latest runs as dots (oldest left, newest right) with a Custom
 * tag when it keeps its own harness, then pause/resume and Run now. Tapping the row opens its harness sheet.
 */
function ScheduleRowItem({ botId, row, onPress, styles }: { botId: string; row: ScheduleRow; onPress: () => void; styles: Styles }) {
  const queryClient = useQueryClient();
  const action = useMutation({ mutationFn: useRpc(botScheduleActionRpc), onSuccess: (data) => queryClient.setQueryData(schedulesKey(botId), data) });
  const [confirmRun, setConfirmRun] = useState(false);
  const [peek, setPeek] = useState<ScheduleRun | null>(null);
  useEffect(() => {
    if (!confirmRun) return;
    const timer = setTimeout(() => setConfirmRun(false), 5000);
    return () => clearTimeout(timer);
  }, [confirmRun]);
  const active = row.status === "active";
  const tag = row.pending ? "Waiting" : row.follow ? null : "Custom";
  const run = () => (confirmRun ? action.mutate({ botId, scheduleId: row.id, action: "run" }, { onSettled: () => setConfirmRun(false) }) : setConfirmRun(true));
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Open ${row.name ?? row.id}`} onPress={onPress} style={styles.row}>
      <ProviderIcon provider={row.harness.provider} size={16} color={active ? styles.colors.foreground : styles.muted} />
      <View style={styles.rowBody}>
        <Text numberOfLines={1} style={[styles.title, !active && { color: styles.muted }]}>
          {row.name ?? row.id}
        </Text>
        <Text numberOfLines={1} style={styles.hint}>
          {whenText(row)}
        </Text>
        {row.runs?.length || tag ? (
          <View style={[styles.trailing, { gap: 6, marginTop: 2 }]}>
            {row.runs?.length ? (
              <View style={[styles.trailing, { gap: 0, marginLeft: -2 }]}>
                {row.runs.map((r) => (
                  <RunDot key={`${r.startedAt}:${r.agentId}`} run={r} onPeek={setPeek} styles={styles} />
                ))}
              </View>
            ) : null}
            {tag ? <Text style={styles.tag}>{tag}</Text> : null}
            {peek ? (
              <Text numberOfLines={1} pointerEvents="none" style={styles.peek}>{`${when(peek.startedAt)} · ${RESULT[peek.status]}`}</Text>
            ) : null}
          </View>
        ) : null}
        {action.error ? <Text style={styles.error}>{String(action.error.message ?? action.error)}</Text> : null}
      </View>
      <View style={styles.trailing}>
        {confirmRun ? null : (
          <RowIcon
            icon={active ? "Pause" : "Play"}
            label={active ? "Pause" : "Resume"}
            disabled={action.isPending}
            onPress={() => action.mutate({ botId, scheduleId: row.id, action: active ? "pause" : "resume" })}
            styles={styles}
          />
        )}
        <RowIcon icon="RotateCw" label={confirmRun ? "Confirm run now" : "Run now"} text={confirmRun ? "Run now?" : undefined} disabled={action.isPending} onPress={run} styles={styles} />
      </View>
    </Pressable>
  );
}

/** Active first by next run, then paused. */
function sortRows(rows: ScheduleRow[]) {
  const key = (r: ScheduleRow) => (r.status === "active" ? (r.nextRunAt ? Date.parse(r.nextRunAt) : Number.MAX_SAFE_INTEGER - 1) : Number.MAX_SAFE_INTEGER);
  return [...rows].sort((a, b) => key(a) - key(b));
}

const HISTORY_PAGE = 20;

/** A small selectable chip. */
function Chip({ label, selected, onPress, styles }: { label: string; selected: boolean; onPress: () => void; styles: Styles }) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected }} onPress={onPress} style={[styles.pill, selected && { backgroundColor: styles.selected }]}>
      <Text numberOfLines={1} style={[styles.hint, selected && { color: styles.title.color }]}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * Every run of the bot's schedules, ended one-off schedules included, newest first, 20 at a time. Tapping a run
 * opens its chat; Paseo shows a finished run's archived chat with its own Unarchive button.
 */
function RunHistory({ botId, open, onOpenChange, openChat, styles }: { botId: string; open: boolean; onOpenChange: (open: boolean) => void; openChat?: (agentId: string) => void; styles: Styles }) {
  const runsRpc = useRpc(botScheduleRunsRpc);
  const [filter, setFilter] = useState<string | null>(null);
  const [limit, setLimit] = useState(HISTORY_PAGE);
  const query = useQuery({
    queryKey: ["homebot.schedule.runs", botId, filter, limit],
    queryFn: () => runsRpc({ botId, scheduleId: filter, limit }),
    enabled: open,
    placeholderData: (prev) => prev,
  });
  const data = query.data;
  const names = new Map((data?.schedules ?? []).map((s) => [s.id, s.name ?? s.id]));
  const choose = (id: string | null) => {
    setFilter(id);
    setLimit(HISTORY_PAGE);
  };
  return (
    <Modal
      title="Schedule history"
      icon={<Icon name="History" size={16} color={styles.title.color} />}
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) choose(null);
      }}
    >
      <Modal.Content>
        {(data?.schedules.length ?? 0) > 1 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
            <Chip label="All" selected={filter === null} onPress={() => choose(null)} styles={styles} />
            {data!.schedules.map((s) => (
              <Chip key={s.id} label={s.name ?? s.id} selected={filter === s.id} onPress={() => choose(s.id)} styles={styles} />
            ))}
          </View>
        ) : null}
        {query.error ? <Text style={styles.error}>{String(query.error.message ?? query.error)}</Text> : null}
        {query.isLoading && !data ? <Text style={styles.hint}>Loading runs…</Text> : null}
        {data && !data.runs.length ? <Text style={styles.hint}>No runs yet.</Text> : null}
        {data?.runs.length ? (
          <SettingsCard>
            {data.runs.map((r) => {
              const agentId = r.agentId;
              const hint = [when(r.startedAt), RESULT[r.status], r.endedAt ? duration(r.startedAt, r.endedAt) : null].filter(Boolean).join(" · ");
              return (
                <LinkRow
                  key={`${r.scheduleId}:${r.startedAt}`}
                  title={names.get(r.scheduleId) ?? r.scheduleId}
                  hint={r.summary ? `${hint}\n${r.summary}` : hint}
                  lead={<Dot color={runColor(styles.colors, r.status)} />}
                  error={r.status === "failed"}
                  onPress={
                    agentId && openChat
                      ? () => {
                          onOpenChange(false);
                          openChat(agentId);
                        }
                      : undefined
                  }
                  styles={styles}
                />
              );
            })}
          </SettingsCard>
        ) : null}
        {data && data.runs.length < data.total ? (
          <Pressable accessibilityRole="button" disabled={query.isFetching} onPress={() => setLimit(limit + HISTORY_PAGE)} style={[styles.pill, { alignSelf: "center", marginTop: 8 }]}>
            <Text style={styles.hint}>{query.isFetching ? "Loading…" : `Show more (${data.total - data.runs.length})`}</Text>
          </Pressable>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

/**
 * The bot's Paseo schedules (new chats started in the bot home), with their latest runs. Each follows the main
 * chat's harness, which Homebot writes into the schedule, or keeps its own, edited in the row's sheet. Ended one-off
 * schedules show only in History.
 */
function BotSchedules({ botId, styles, open }: { botId: string; styles: Styles; open?: (id: string) => void }) {
  const list = useRpc(botSchedulesRpc);
  const query = useQuery({ queryKey: schedulesKey(botId), queryFn: () => list({ botId }), refetchInterval: 30_000 });
  const [openId, setOpenId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const rows = sortRows((query.data?.rows ?? []).filter((r) => r.status !== "completed"));
  const row = rows.find((r) => r.id === openId);
  const runCount = query.data?.runCount ?? 0;
  return (
    <SettingsSection
      title="Schedules"
      trailing={runCount ? <HeaderAction icon="History" label={`History (${runCount})`} onPress={() => setHistoryOpen(true)} styles={styles} /> : null}
    >
      <SettingsCard>
        {rows.map((r) => (
          <ScheduleRowItem key={r.id} botId={botId} row={r} onPress={() => setOpenId(r.id)} styles={styles} />
        ))}
        {!rows.length ? (
          <View style={styles.stack}>
            <Text style={query.error ? styles.error : styles.hint}>
              {query.error ? String(query.error.message) : query.isLoading ? "…" : "None. A Paseo schedule whose working folder is the bot home shows up here."}
            </Text>
          </View>
        ) : null}
      </SettingsCard>
      {query.data?.mainError && rows.length ? <Text style={[styles.error, { marginTop: 8 }]}>Main chat harness: {query.data.mainError}</Text> : null}
      {row && query.data ? <ScheduleSheet botId={botId} row={row} list={query.data} onClose={() => setOpenId(null)} styles={styles} /> : null}
      <RunHistory botId={botId} open={historyOpen} onOpenChange={setHistoryOpen} openChat={open} styles={styles} />
    </SettingsSection>
  );
}

type ScheduleList = { target: ScheduleHarness | null; targetUnattended: boolean };
/** A provider's modes as a select (see `modeOptions`); null for a provider without modes, so a card leaves no empty row. */
function useModeRow(provider: string, value: string | null, onChange: (modeId: string | null) => void, disabled?: boolean) {
  const modes = useModes(provider);
  const list = modes.data ?? [];
  if (!list.length && !value) return null;
  return <SettingsSelect key="mode" label="Mode" value={value ?? DEFAULT_MODE} options={modeOptions(list, value)} disabled={disabled || modes.isLoading} onValueChange={(next) => onChange(next === DEFAULT_MODE ? null : next)} />;
}

/**
 * The harness form both sheets share: Model, Thinking and Mode as equal rows of one card, divided like any settings
 * card, after an optional first row (the schedule sheet's Follow switch) and the Profile row (see `useProfileRow`).
 */
function HarnessForm({
  first,
  value,
  onHarness,
  onMode,
  onProfile,
  disabled,
  styles,
}: {
  first?: ReactNode;
  value: HarnessDraft;
  onHarness: (provider: string, model: string | null, thinking: string | null) => void;
  onMode: (modeId: string | null) => void;
  onProfile: (draft: HarnessDraft) => void;
  disabled?: boolean;
  styles: Styles;
}) {
  const profile = useProfileRow({ value, onPick: onProfile, disabled, colors: styles.colors });
  const rows = useHarnessRows({ provider: value.provider, model: value.model, thinking: value.thinking, onChange: onHarness, disabled, colors: styles.colors });
  const mode = useModeRow(value.provider, value.modeId, onMode, disabled);
  return (
    <SettingsCard>
      {first}
      {profile}
      {rows}
      {mode}
    </SettingsCard>
  );
}

/** A sheet's main action as a primary button, outside its cards and right-aligned, with an optional short note (or error) to its left. */
function SheetFooter({ note, error, label, disabled, onPress, styles }: { note?: string | null; error?: unknown; label: string; disabled?: boolean; onPress: () => void; styles: Styles }) {
  const text = error ? String((error as Error).message ?? error) : note;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 12 }}>
      {text ? <Text style={[error ? styles.error : styles.hint, { flexShrink: 1, textAlign: "right" }]}>{text}</Text> : null}
      <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress} style={({ pressed }) => [styles.primary, pressed && { opacity: 0.85 }, disabled && { opacity: 0.5 }]}>
        <Text style={styles.primaryText}>{label}</Text>
      </Pressable>
    </View>
  );
}

function ScheduleSheet({ botId, row, list, onClose, styles }: { botId: string; row: ScheduleRow; list: ScheduleList; onClose: () => void; styles: Styles }) {
  const queryClient = useQueryClient();
  const done = { onSuccess: (data: unknown) => queryClient.setQueryData(schedulesKey(botId), data) };
  const follow = useMutation({ mutationFn: useRpc(botScheduleFollowRpc), ...done });
  const setHarness = useMutation({ mutationFn: useRpc(botScheduleHarnessRpc), ...done });
  // Unsaved switch and picker state; null is "as saved". The sheet unmounts on close, which discards it.
  const [edit, setEdit] = useState<{ follow: boolean; draft: HarnessDraft } | null>(null);
  const busy = follow.isPending || setHarness.isPending;
  const error = follow.error ?? setHarness.error;
  const stored = draftOf(row.stored);
  const target = list.target ? draftOf(list.target) : stored;
  const following = edit?.follow ?? row.follow;
  const draft = edit?.draft ?? stored;
  // Following shows what will run: the target. Turning it off starts the pickers from what was shown.
  const shown = following ? (row.follow ? stored : target) : draft;
  const plan = planScheduleSave(row, following, draft);
  const save = () => {
    const reset = { onSuccess: () => setEdit(null) };
    if (plan.kind === "follow" || plan.kind === "unfollow") follow.mutate({ botId, scheduleId: row.id, follow: plan.kind === "follow" }, reset);
    else if (plan.kind === "harness") setHarness.mutate({ botId, scheduleId: row.id, ...plan.draft }, reset);
  };
  const when = [
    row.cadence,
    row.status === "active" && row.nextRunAt ? `next ${new Date(row.nextRunAt).toLocaleString()}` : cap(row.status),
    row.lastRunAt ? `last ran ${ago(row.lastRunAt)}` : null,
  ];
  const explain = following
    ? row.pending
      ? "Decided once the main chat's harness resolves on this host."
      : `Main chat's model and thinking, ${list.targetUnattended ? "run unattended" : "in its own mode"}. An edit made elsewhere turns this off.`
    : row.follow
      ? "Once saved, keeps the harness below."
      : CUSTOM_WHY[row.note ?? "owner"];
  return (
    <Modal title={row.name ?? row.id} icon={<Icon name="CalendarClock" size={16} color={styles.title.color} />} open onOpenChange={(o) => !o && onClose()}>
      <Modal.Content>
        <Text style={styles.hint}>
          {when.filter(Boolean).join(" · ")}
          {`\nSchedule ${row.id}. Its prompt and cadence are edited in Paseo's schedules.`}
        </Text>
        <HarnessForm
          first={<SettingsSwitch key="follow" label="Follow main chat" hint={explain} value={following} disabled={busy} onValueChange={(on) => setEdit({ follow: on, draft: on ? draft : shown })} />}
          value={shown}
          disabled={busy || following}
          onHarness={(provider, model, thinking) => setEdit({ follow: false, draft: { provider, model, thinking, modeId: provider === draft.provider ? draft.modeId : null } })}
          onMode={(modeId) => setEdit({ follow: false, draft: { ...draft, modeId } })}
          onProfile={(next) => setEdit({ follow: false, draft: next })}
          styles={styles}
        />
        <SheetFooter error={error} label={busy ? "Saving…" : "Save"} disabled={plan.kind === "none" || busy} onPress={save} styles={styles} />
      </Modal.Content>
    </Modal>
  );
}

type Change = [icon: string, text: string, struck?: boolean];
function fileChangeLine(f: { path: string; status: "added" | "updated" | "removed" }): Change {
  const icon = f.status === "added" ? "Plus" : f.status === "removed" ? "Minus" : "ArrowRight";
  return [icon, `memory/${f.path} (${f.status})`, f.status === "removed"];
}

/** Structure review: traced fact moves between files, then anything the trace could not account for. */
function structureLines(s: { moves?: TidyMove[]; warnings?: TidyWarnings }): Change[] {
  const w = s.warnings;
  const out: Change[] = (s.moves ?? []).map((m) => ["ArrowRight", `memory/${m.from} → memory/${m.to} · ${plural(m.lines, "line")}`]);
  if (w?.lost.length) {
    out.push(["TriangleAlert", `${plural(w.lost.length, "fact")} not found after the review (reworded or lost; Restore if lost):`]);
    for (const l of w.lost) out.push(["Minus", l, true]);
  }
  if (w?.unsourced.length) {
    out.push(["TriangleAlert", `${plural(w.unsourced.length, "new fact")} with no source in memory/:`]);
    for (const l of w.unsourced) out.push(["Plus", l]);
  }
  for (const d of w?.dangling ?? []) out.push(["TriangleAlert", `MEMORY.md points to missing memory/${d}`]);
  if (w?.demoted?.length) {
    out.push(["TriangleAlert", `${plural(w.demoted.length, "fact")} moved out of MEMORY.md (no longer loaded at every start):`]);
    for (const l of w.demoted) out.push(["ArrowDown", l]);
  }
  return out;
}

const signalLine = (s: TidySignal): Change => ["Search", `${s.kind === "duplicate" ? s.path : `memory/${s.path}`} · ${s.kind}: ${s.detail}`];

function summaryLines(last: NonNullable<TidyStatus["last"]>): Change[] {
  const files = last.files.filter((f) => !(last.moved && f.path === "archive.md"));
  return [
    ...(last.note ? [["Sparkles", last.note] as Change] : []),
    ...structureLines(last),
    ...files.map(fileChangeLine),
    ...(last.moved ? [["ArrowRight", `${plural(last.moved, "line")} moved to memory/archive.md`] as [string, string]] : []),
    ...(last.refreshed ? [["ArrowUp", `${plural(last.refreshed, "line")} in use, moved up`] as [string, string]] : []),
    ...(last.dropped ? [["EyeOff", `${plural(last.dropped, "secret-looking line")} left out`] as [string, string]] : []),
  ];
}

function PairBlock({ pair, styles }: { pair: DiffPair; styles: Styles }) {
  return (
    <View style={styles.pair}>
      {pair.kind === "merged" ? <Text style={styles.hint}>{`Merged ${pair.from.length} → 1`}</Text> : null}
      {pair.from.map((line, i) => (
        <Line key={`f${i}`} icon="Minus" text={displayLine(line)} struck styles={styles} />
      ))}
      <Line icon="ArrowRight" text={displayLine(pair.to)} styles={styles} />
    </View>
  );
}

/** Structured, lineage-aware MEMORY.md diff: Added, Updated/Merged pairs, Removed, and collapsible Minor tweaks. */
function MemoryDiffView({ group, styles }: { group: DiffGroup; styles: Styles }) {
  const [showMinor, setShowMinor] = useState(false);
  return (
    <View style={[styles.stack, { borderTopWidth: 1, borderTopColor: styles.colors.border, gap: 10 }]}>
      {group.added.length ? (
        <View style={{ gap: 6 }}>
          <Text style={styles.sectionLabel}>{`Added (${group.added.length})`}</Text>
          {group.added.map((l, i) => (
            <Line key={`a${i}`} icon="Plus" text={displayLine(l)} styles={styles} />
          ))}
        </View>
      ) : null}
      {group.changed.length ? (
        <View style={{ gap: 8 }}>
          <Text style={styles.sectionLabel}>{`Updated & merged (${group.changed.length})`}</Text>
          {group.changed.map((pair, i) => (
            <PairBlock key={`c${i}`} pair={pair} styles={styles} />
          ))}
        </View>
      ) : null}
      {group.removed.length ? (
        <View style={{ gap: 6 }}>
          <Text style={styles.sectionLabel}>{`Removed / moved (${group.removed.length})`}</Text>
          {group.removed.map((l, i) => (
            <Line key={`r${i}`} icon="Minus" text={displayLine(l)} struck styles={styles} />
          ))}
        </View>
      ) : null}
      {group.polished.length ? (
        <View style={{ gap: 8 }}>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: showMinor }} onPress={() => setShowMinor(!showMinor)} style={styles.trailing}>
            <Icon name={showMinor ? "ChevronUp" : "ChevronDown"} size={14} color={styles.muted} />
            <Text style={styles.hint}>{`${showMinor ? "Hide" : "Show"} ${plural(group.polished.length, "minor edit")} (date / wording / pointer)`}</Text>
          </Pressable>
          {showMinor
            ? group.polished.map((pair, i) => <PairBlock key={`p${i}`} pair={pair} styles={styles} />)
            : null}
        </View>
      ) : null}
    </View>
  );
}

function Line({ icon, text, struck, styles }: { icon: string; text: string; struck?: boolean; styles: Styles }) {
  return (
    <View style={styles.line}>
      <View style={{ paddingTop: 2 }}>
        <Icon name={icon} size={14} color={styles.muted} />
      </View>
      <Text style={[styles.title, { flex: 1 }, struck && styles.struck]}>{text}</Text>
    </View>
  );
}

/** A row that shows or hides what sits under it. */
function Disclosure({ label, open, onToggle, styles, compact, hint, error }: { error?: boolean; hint?: string; compact?: boolean; label: string; open: boolean; onToggle: () => void; styles: Styles }) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={onToggle} style={compact ? [styles.trailing, { paddingVertical: 4 }] : styles.row}>
      <View style={styles.rowBody}>
        <Text style={compact ? styles.hint : styles.title}>{label}</Text>
        {hint ? <Text style={error ? styles.error : styles.hint}>{hint}</Text> : null}
      </View>
      <Icon name={open ? "ChevronUp" : "ChevronDown"} size={16} color={styles.muted} />
    </Pressable>
  );
}

/** Two independent memory tasks share one snapshot history. */
function MemoryTidy({ botId, styles }: { botId: string; styles: Styles }) {
  const status = useRpc(tidyStatusRpc);
  const historyRpc = useRpc(tidyHistoryRpc);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [confirmRowId, setConfirmRowId] = useState<string | null>(null);
  const [lastDiffOpen, setLastDiffOpen] = useState(false);
  const [openRowDiffs, setOpenRowDiffs] = useState<Record<string, boolean>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [structureOpen, setStructureOpen] = useState(false);
  const query = useQuery({ queryKey: ["homebot.tidy", botId], queryFn: () => status({ botId }), refetchInterval: (q) => (q.state.data?.running ? 3_000 : 20_000) });
  const data = query.data;
  const historyQuery = useQuery({
    queryKey: ["homebot.tidy.history", botId, data?.changeCount ?? 0, data?.last?.changeId ?? ""],
    queryFn: () => historyRpc({ botId }),
    enabled: historyOpen || lastDiffOpen,
    placeholderData: (prev) => prev,
  });
  const refetch = () => {
    void query.refetch();
    if (historyOpen || lastDiffOpen) void historyQuery.refetch();
  };
  const now = useMutation({ mutationFn: useRpc(tidyNowRpc), onSettled: refetch });
  const set = useMutation({ mutationFn: useRpc(tidySetRpc), onSettled: refetch });
  const undo = useMutation({ mutationFn: useRpc(tidyUndoRpc), onSettled: refetch });
  const review = useMutation({ mutationFn: useRpc(tidyRestructureRpc), onSettled: refetch });
  const error = query.error ?? now.error ?? set.error ?? review.error ?? (historyOpen ? null : undo.error ?? (lastDiffOpen ? historyQuery.error : null));
  const run = data?.lastRun;
  const st = data?.structure;
  const reviewRun = st?.lastRun;
  const reviewText =
    data?.runningKind === "restructure"
      ? "Reviewing structure now…"
      : reviewRun
        ? `${ago(reviewRun.at)}${reviewRun.by === "now" ? " (Review now)" : ""} · ${reviewRun.error ? `failed, ${reviewRun.error}` : reviewRun.changed ? "reorganized" : "structure fine, nothing changed"}`
        : "Not run yet";
  const runText = data?.runningKind === "tidy-up"
    ? "Tidying now…"
    : run
      ? `${ago(run.at)}${run.by === "now" ? " (Tidy now)" : ""} · ${run.error ? `failed, ${run.error}` : run.changed ? `${plural(run.chats, "chat")} read` : `nothing to change from ${plural(run.chats, "chat")}`}`
      : "Not run yet";
  const schedule = data?.on ? (data.every === "week" ? "Weekly" : "Nightly") : "Off";
  const lastDiffSummary = data?.last ? diffCountsText(data.last.counts) : "";
  const lastGroup = useMemo(() => {
    if (!lastDiffOpen || !data?.last || !historyQuery.data) return null;
    const row = historyQuery.data.rows.find((r) => r.id === data.last!.changeId);
    if (!row || (!row.added.length && !row.removed.length)) return null;
    return groupMemoryDiff(row.added, row.removed);
  }, [lastDiffOpen, data?.last, historyQuery.data]);
  return (
    <SettingsSection
      title="Memory"
      trailing={data?.changeCount ? <HeaderAction icon="History" label={`History (${data.changeCount})`} onPress={() => setHistoryOpen(true)} styles={styles} /> : null}
    >
      {data && st ? (
        <View style={{ gap: 12 }}>
          <SettingsCard>
            <View style={styles.stack}>
              <View style={styles.trailing}>
                <Text style={[styles.title, { flex: 1, fontWeight: "500" }]}>Chat tidy-up</Text>
                <HeaderAction icon="Sparkles" label={data.runningKind === "tidy-up" ? "Tidying…" : "Tidy now"} disabled={data.running || now.isPending} onPress={() => now.mutate({ botId })} styles={styles} />
              </View>
              <Text style={styles.hint}>Saves new facts and preferences from recent chats to memory.</Text>
            </View>
            {data.last ? (
              <Disclosure label="Last run" hint={runText} error={!!run?.error} open={changesOpen} onToggle={() => setChangesOpen(!changesOpen)} styles={styles} />
            ) : (
              <LinkRow title="Last run" hint={runText} error={!!run?.error} styles={styles} />
            )}
            {data.turnedOff ? <Text style={[styles.error, styles.stack]}>Turned off after repeated failures: {data.turnedOff}</Text> : null}
            {changesOpen && data.last ? (
              <View style={styles.stack}>
                {!run?.changed || data.runningKind === "tidy-up" ? <Text style={styles.hint}>Last changes · {ago(data.last.at)}</Text> : null}
                {summaryLines(data.last).map(([icon, text, struck], i) => <Line key={i} icon={icon} text={text} struck={struck} styles={styles} />)}
                {lastDiffSummary ? (
                  <>
                    <Disclosure compact label={`MEMORY.md diff · ${lastDiffSummary}`} open={lastDiffOpen} onToggle={() => setLastDiffOpen(!lastDiffOpen)} styles={styles} />
                    {lastDiffOpen ? (
                      lastGroup ? (
                        <MemoryDiffView group={lastGroup} styles={styles} />
                      ) : (
                        <View style={styles.stack}>
                          <Text style={styles.hint}>{historyQuery.isLoading ? "Loading diff…" : "Diff unavailable."}</Text>
                        </View>
                      )
                    ) : null}
                  </>
                ) : null}
              </View>
            ) : null}
            <Disclosure label={`Schedule · ${schedule}`} open={settingsOpen} onToggle={() => setSettingsOpen(!settingsOpen)} styles={styles} />
            {settingsOpen ? (
              <>
                <SettingsSwitch
                  label="Tidy memory automatically"
                  hint={data.on ? "From 3 AM, when there are new chats" : undefined}
                  value={data.on}
                  disabled={set.isPending}
                  onValueChange={(on) => set.mutate({ botId, on })}
                />
                {data.on ? (
                  <View style={styles.segments}>
                    {(["night", "week"] as const).map((every, i) => {
                      const selected = data.every === every;
                      return (
                        <Pressable
                          key={every}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          disabled={set.isPending || selected}
                          onPress={() => set.mutate({ botId, every })}
                          style={{ flex: 1, alignItems: "center", paddingVertical: 6, backgroundColor: selected ? styles.selected : "transparent", borderLeftWidth: i ? 1 : 0, borderLeftColor: styles.colors.border }}
                        >
                          <Text style={[styles.hint, selected && { color: styles.title.color, fontWeight: "500" }]}>{every === "week" ? "Once a week" : "Every night"}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}
              </>
            ) : null}
          </SettingsCard>
          <SettingsCard>
            <View style={styles.stack}>
              <View style={styles.trailing}>
                <Text style={[styles.title, { flex: 1, fontWeight: "500" }]}>Structure review</Text>
                <HeaderAction icon="Folders" label={data.runningKind === "restructure" ? "Reviewing…" : "Review now"} disabled={data.running || review.isPending} onPress={() => review.mutate({ botId })} styles={styles} />
              </View>
              <Text style={styles.hint}>Reorganizes existing memory by splitting or merging topic files and fixing links. Keeps the facts intact.</Text>
            </View>
            {st.last ? (
              <Disclosure label="Last review" hint={reviewText} error={!!reviewRun?.error} open={structureOpen} onToggle={() => setStructureOpen(!structureOpen)} styles={styles} />
            ) : (
              <LinkRow title="Last review" hint={reviewText} error={!!reviewRun?.error} styles={styles} />
            )}
            {structureOpen && st.last ? (
              <View style={styles.stack}>
                {!reviewRun?.changed || data.runningKind === "restructure" ? <Text style={styles.hint}>Last changes · {ago(st.last.at)}</Text> : null}
                {summaryLines(st.last).map(([icon, text, struck], i) => <Line key={i} icon={icon} text={text} struck={struck} styles={styles} />)}
              </View>
            ) : null}
            {st.signals.length ? (
              <>
                <Disclosure label={plural(st.signals.length, "suggestion")} hint="Detected automatically" open={suggestionsOpen} onToggle={() => setSuggestionsOpen(!suggestionsOpen)} styles={styles} />
                {suggestionsOpen ? (
                  <View style={styles.stack}>
                    {st.signals.map((sig, i) => {
                      const [icon, text] = signalLine(sig);
                      return <Line key={i} icon={icon} text={text} styles={styles} />;
                    })}
                  </View>
                ) : null}
              </>
            ) : null}
            <SettingsSwitch
              label="Weekly review"
              hint="Sundays from 5 AM · Up to 3 changes"
              value={st.on}
              disabled={set.isPending}
              onValueChange={(on) => set.mutate({ botId, restructure: on })}
            />
          </SettingsCard>
        </View>
      ) : null}
      {error ? <Text style={[styles.error, { marginTop: 8 }]}>{String(error.message ?? error)}</Text> : null}
      <Modal
        title="Memory history"
        icon={<Icon name="History" size={16} color={styles.title.color} />}
        open={historyOpen}
        onOpenChange={(open) => {
          setHistoryOpen(open);
          setConfirmRowId(null);
          if (!open) setOpenRowDiffs({});
          undo.reset();
        }}
      >
        <Modal.Content>
          {undo.error ? <Text style={[styles.error, { marginBottom: 8 }]}>{String(undo.error.message ?? undo.error)}</Text> : null}
          {historyQuery.error ? <Text style={[styles.error, { marginBottom: 8 }]}>{String(historyQuery.error.message ?? historyQuery.error)}</Text> : null}
          {historyQuery.isLoading && !historyQuery.data ? <Text style={styles.hint}>Loading history…</Text> : null}
          {historyQuery.data?.rows.map((row) => {
            const label = row.by === "restore" ? "Restored" : row.by === "restructure" ? "Structure review" : "Tidy-up";
            const summary = diffCountsText(row.counts);
            const parts = [ago(row.at)];
            if (summary) parts.push(summary);
            else if (!row.files.length) parts.push("no index diff");
            if (row.files.length) parts.push(plural(row.files.length, "file"));
            const hint = parts.join(" · ");
            const confirming = confirmRowId === row.id;
            const diffOpen = !!openRowDiffs[row.id];
            const group = diffOpen && (row.added.length || row.removed.length) ? groupMemoryDiff(row.added, row.removed) : null;
            return (
              <SettingsCard key={row.id}>
                {row.atSnapshot ? (
                  <SettingsRow label={label} hint={`${hint} · restored to before this`} />
                ) : !row.restorable ? (
                  <SettingsRow label={label} hint={`${hint} · view only`} />
                ) : (
                  <SettingsAction
                    label={label}
                    hint={hint}
                    actionLabel={row.by === "restore" ? "Undo restore" : "Restore"}
                    disabled={undo.isPending || !!data?.running}
                    onPress={() => setConfirmRowId(confirming ? null : row.id)}
                  />
                )}
                {confirming && row.restorable ? (
                  <View style={[styles.stack, { borderTopWidth: 1, borderTopColor: styles.colors.border }]}>
                    <Text style={row.overwritesNewer ? styles.error : styles.hint}>
                      {row.overwritesNewer
                        ? "Newer tidy-ups or edits exist after this point. Restoring replaces memory/ with the snapshot from before this change (tidy-log.md is kept, and current memory/ is backed up first)."
                        : "Replaces memory/ with the snapshot from before this change (tidy-log.md is kept, and current memory/ is backed up first)."}
                    </Text>
                    <View style={{ flexDirection: "row", gap: 8, marginTop: 4 }}>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setConfirmRowId(null)}
                        style={styles.pill}
                      >
                        <Text style={styles.hint}>Cancel</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        disabled={undo.isPending || !!data?.running}
                        onPress={() => {
                          setConfirmRowId(null);
                          undo.mutate({ botId, rowId: row.id });
                        }}
                        style={[styles.pill, { backgroundColor: styles.selected }]}
                      >
                        <Text style={[styles.hint, { color: styles.title.color, fontWeight: "500" }]}>Confirm restore</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}
                {row.note || row.files.length || row.moves?.length || row.warnings ? (
                  <View style={styles.stack}>
                    {row.note ? <Line icon="Sparkles" text={row.note} styles={styles} /> : null}
                    {structureLines(row).map(([icon, text, struck], i) => (
                      <Line key={`m${i}`} icon={icon} text={text} struck={struck} styles={styles} />
                    ))}
                    {row.files.map((f, i) => {
                      const [icon, text, struck] = fileChangeLine(f);
                      return <Line key={`f${i}`} icon={icon} text={text} struck={struck} styles={styles} />;
                    })}
                  </View>
                ) : null}
                {summary ? (
                  <>
                    <Disclosure
                      label={`MEMORY.md diff · ${summary}`}
                      open={diffOpen}
                      onToggle={() => setOpenRowDiffs((prev) => ({ ...prev, [row.id]: !prev[row.id] }))}
                      styles={styles}
                    />
                    {group ? <MemoryDiffView group={group} styles={styles} /> : null}
                  </>
                ) : null}
              </SettingsCard>
            );
          })}
        </Modal.Content>
      </Modal>
    </SettingsSection>
  );
}

/**
 * The main chat's harness from homebot.json. Saving checks it on this host and writes the file; the running main
 * keeps its harness, so the sheet then offers a new main chat.
 */
function MainHarness({ botId, onNewMain, styles }: { botId: string; onNewMain: () => void; styles: Styles }) {
  const read = useRpc(botMainRpc);
  const query = useQuery({ queryKey: ["homebot.main", botId], queryFn: () => read({ botId }) });
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: useRpc(botSetMainRpc),
    onSuccess: () => {
      void query.refetch();
      void queryClient.invalidateQueries({ queryKey: schedulesKey(botId) });
    },
  });
  const data = query.data;
  const { providers, models } = useHarnesses(data?.provider ?? "claude");
  const modes = useModes(data?.provider ?? "claude");
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<{ provider: string; model: string | null; thinking: string | null; modeId: string | null } | null>(null);
  const [saved, setSaved] = useState(false);
  const current = draft ?? (data ? { provider: data.provider, model: data.model, thinking: data.thinking, modeId: data.modeId } : null);
  const changed =
    !!draft && !!data && (draft.provider !== data.provider || draft.model !== data.model || draft.thinking !== data.thinking || draft.modeId !== data.modeId);
  const modelId = data?.resolved ? data.resolved.slice(data.provider.length + 1) : (data?.model ?? null);
  const modelText = (modelId && models.data?.find((m) => m.id === modelId)?.label) ?? modelId ?? "default model";
  const resolvedModel = modelId ? models.data?.find((m) => m.id === modelId) : undefined;
  const thinkingId = data?.resolvedThinking ?? resolvedModel?.defaultThinking ?? null;
  const thinkingText = thinkingId ? (resolvedModel?.thinking.find((t) => t.id === thinkingId)?.label ?? thinkingId) : null;
  // Unset: the provider's default mode, as Thinking shows the model's default level.
  const modeText = data?.resolvedMode ? (modes.data?.find((m) => m.id === data.resolvedMode)?.label ?? data.resolvedMode) : (modes.data?.find((m) => m.isDefault)?.label ?? null);
  // Saved fields that exactly equal a profile read as that profile, as in the sheet's Model row.
  const profiles = useProfiles();
  const profile = data ? profileOf(profiles.data, data) : undefined;
  const fields = data ? [harnessLabel(providers.data, data.provider), modelText, thinkingText, modeText].filter(Boolean).join(" · ") : "…";
  const hint = data?.error ?? profile?.name ?? fields;
  const openSheet = () => {
    setDraft(null);
    setSaved(false);
    save.reset();
    setOpen(true);
  };
  return (
    <>
      <SettingsCard>
        <LinkRow
          title="Main chat harness"
          hint={hint}
          lead={profile ? <ProfileIcon profile={profile} size={16} colors={styles.colors} /> : data ? <ProviderIcon provider={data.provider} size={16} color={styles.colors.foreground} /> : undefined}
          onPress={openSheet}
          styles={styles}
        />
      </SettingsCard>
      <Modal title="Main chat harness" icon={<Icon name="Cpu" size={16} color={styles.title.color} />} open={open} onOpenChange={setOpen}>
        <Modal.Content>
        <Text style={styles.hint}>Channel chats and fallback workers use this, mode included; following schedules take the model but run unattended.</Text>
        {current ? (
          <HarnessForm
            value={current}
            disabled={save.isPending}
            onHarness={(provider, model, thinking) => {
              // Another provider starts from its default mode: Claude's Auto, else the provider's own.
              setDraft({ provider, model, thinking, modeId: provider === current.provider ? current.modeId : provider === "claude" ? "auto" : null });
              setSaved(false);
            }}
            onMode={(modeId) => {
              setDraft({ ...current, modeId });
              setSaved(false);
            }}
            onProfile={(next) => {
              setDraft(next);
              setSaved(false);
            }}
            styles={styles}
          />
        ) : null}
        {saved ? (
          <SheetFooter
            note={`Saved; the current main chat keeps its harness.${save.data?.followed ? ` ${plural(save.data.followed, "schedule")} now follow${save.data.followed === 1 ? "s" : ""} it.` : ""}`}
            label="New main chat"
            onPress={() => {
              setOpen(false);
              onNewMain();
            }}
            styles={styles}
          />
        ) : (
          <SheetFooter
            note="Takes effect at the next main chat."
            error={save.error}
            label={save.isPending ? "Checking…" : "Save"}
            disabled={!changed || save.isPending}
            onPress={() => draft && save.mutate({ botId, ...draft }, { onSuccess: () => (setSaved(true), setDraft(null)) })}
            styles={styles}
          />
        )}
        </Modal.Content>
      </Modal>
    </>
  );
}

const ARCHIVE_PRESETS: ReadonlyArray<{ hours: number | null; label: string }> = [
  { hours: 12, label: "12h" },
  { hours: 24, label: "1d" },
  { hours: 72, label: "3d" },
  { hours: 168, label: "7d" },
  { hours: null, label: "Off" },
];

function archiveLabel(hours: number | null) {
  if (hours === null) return "Off";
  return hours >= 24 && hours % 24 === 0 ? `${hours / 24}d` : `${hours}h`;
}

/** Auto-archive idle channel side chats (Slack, Feishu); manual side chats are untouched. */
function ChannelArchive({ botId, styles }: { botId: string; styles: Styles }) {
  const fetch = useRpc(botChannelsRpc);
  const query = useQuery({ queryKey: ["homebot.channels", botId], queryFn: () => fetch({ botId }) });
  const save = useMutation({ mutationFn: useRpc(botSetChannelsRpc), onSuccess: () => void query.refetch() });
  const [open, setOpen] = useState(false);
  const current = query.data?.archiveAfterHours;
  const error = query.error ?? save.error;
  return (
    <>
      <Disclosure
        label={`Auto-archive channel chats${current !== undefined ? ` · ${archiveLabel(current)}` : ""}`}
        open={open}
        onToggle={() => setOpen(!open)}
        styles={styles}
      />
      {open ? (
        <>
          <View style={{ paddingHorizontal: 16, paddingBottom: 8 }}>
            <Text style={styles.hint}>Idle Slack and Feishu chats (manual side chats stay open)</Text>
          </View>
          <View style={styles.segments}>
            {ARCHIVE_PRESETS.map(({ hours, label }, i) => {
              const selected = current === hours;
              return (
                <Pressable
                  key={label}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  disabled={save.isPending || selected || current === undefined}
                  onPress={() => save.mutate({ botId, archiveAfterHours: hours })}
                  style={{
                    flex: 1,
                    alignItems: "center",
                    paddingVertical: 6,
                    backgroundColor: selected ? styles.selected : "transparent",
                    borderLeftWidth: i ? 1 : 0,
                    borderLeftColor: styles.colors.border,
                  }}
                >
                  <Text style={[styles.hint, selected && { color: styles.title.color, fontWeight: "500" }]}>{label}</Text>
                </Pressable>
              );
            })}
          </View>
          {error ? (
            <View style={{ paddingHorizontal: 16, paddingBottom: 8 }}>
              <Text style={styles.error}>{String(error.message ?? error)}</Text>
            </View>
          ) : null}
        </>
      ) : null}
    </>
  );
}

/**
 * Opens the bot's tab for one channel. The tabs belong to the separate homebot-channels plugin; homebot only knows
 * their panel ids.
 */
function ChannelRow({ id, label, botId, workspaceId }: { id: "slack" | "feishu"; label: string; botId: string; workspaceId: string }) {
  const layout = useWorkspaceLayout(workspaceId);
  const [error, setError] = useState("");
  const open = () => {
    setError("");
    try {
      layout.open({ panelId: `homebot-channels/${id}`, params: { botId } }, { placement: { type: "explorer" } });
    } catch {
      setError(`${label} needs the homebot-channels plugin on this host, in a version that matches this homebot.`);
    }
  };
  return <SettingsAction label={label} hint={`The bot's ${label} channel tab`} error={error || null} actionLabel="Open" onPress={open} />;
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
  const prefs = useSettings(homebotPrefs);
  const [confirmNewMain, setConfirmNewMain] = useState(false);
  // While set, a rotation is under way from this main (null: there was none); the new main is shown once it exists.
  const [rotatingFrom, setRotatingFrom] = useState<string | null | undefined>(undefined);
  const mainId = hb?.mainAgentId ?? null;
  const retire = useMutation({ mutationFn: useRpc(botRetireRpc) });
  const [confirmRetire, setConfirmRetire] = useState(false);
  const layoutOf = useWorkspaceLayout(workspaceId);
  const open = navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined;
  useEffect(() => {
    if (rotatingFrom === undefined || !mainId || mainId === rotatingFrom) return;
    setRotatingFrom(undefined);
    showChat(layoutOf, mainId, rotatingFrom);
  }, [rotatingFrom, mainId, layoutOf]);
  useEffect(() => {
    if (rotatingFrom === undefined) return;
    const timer = setTimeout(() => setRotatingFrom(undefined), 5 * 60_000);
    return () => clearTimeout(timer);
  }, [rotatingFrom]);
  const startNewMain = () => newMain.mutate({ botId }, { onSuccess: () => setRotatingFrom(mainId) });
  const askNewMain = () => (prefs.status === "ready" && !prefs.values.confirmNewMain ? startNewMain() : setConfirmNewMain(true));

  if (!hb) {
    return (
      <View style={[styles.root, { padding: 24, alignItems: "center", gap: 8 }]}>
        <Icon name="Bot" size={20} color={styles.muted} />
        <Text style={styles.hint}>This workspace is not a bot.</Text>
      </View>
    );
  }

  const main = groups.find((g) => g.key === "main")?.items ?? [];
  const newMainButton = <NewMainButton busy={newMain.isPending || rotatingFrom !== undefined} onPress={askNewMain} styles={styles} />;
  const side = groups.find((g) => g.key === "side")?.items ?? [];
  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.body}>
      <SettingsSection title="Chats">
        <SettingsCard>
          {main.length ? (
            main.map((ref) => <AgentRow key={ref.key} agentRef={ref} role="Main" trailing={newMainButton} styles={styles} open={open} />)
          ) : (
            <LinkRow title="No main chat" trailing={newMainButton} styles={styles} />
          )}
          {side.map((ref) => (
            <AgentRow key={ref.key} agentRef={ref} role="Side" styles={styles} open={open} />
          ))}
        </SettingsCard>
        {newMain.error ? <Text style={[styles.error, { marginTop: 8 }]}>{String(newMain.error.message ?? newMain.error)}</Text> : null}
        <ConfirmNewMain open={confirmNewMain} onOpenChange={setConfirmNewMain} onConfirm={startNewMain} colors={theme.colors} />
      </SettingsSection>
      <BotSchedules botId={botId} styles={styles} open={open} />
      <MemoryTidy botId={botId} styles={styles} />
      <SettingsSection title="Bot">
        <MainHarness botId={botId} onNewMain={askNewMain} styles={styles} />
        <SettingsCard>
          <View style={styles.stack}>
            <Text style={styles.title}>Home</Text>
            <Text selectable style={styles.hint}>
              {hb.home}
            </Text>
          </View>
          <ChannelRow id="slack" label="Slack" botId={botId} workspaceId={workspaceId} />
          <ChannelRow id="feishu" label="Feishu" botId={botId} workspaceId={workspaceId} />
          <ChannelArchive botId={botId} styles={styles} />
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

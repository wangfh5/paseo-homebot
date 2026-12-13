import type { PluginIconProps } from "@getpaseo/plugin";
import {
  type PluginHostProps,
  type PluginScreenProps,
  type PluginSidebarItemProps,
  type WorkspaceRef,
  useAgents,
  useHosts,
  useRpc,
  useWorkspace,
  useWorkspaceLayout,
  useWorkspaces,
} from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Animated, Platform, Pressable, Text, View } from "react-native";
import { botIconOf, botMetaOf, botOpenMainRpc, botSyncRpc } from "../shared/rpc";
import { OrphanCleanupModal } from "./orphan-modal";
import { type Bucket, badgeBucket, waitingRingSvg } from "./status";

type Colors = PluginHostProps["theme"]["colors"];

const LABELS = { needs_input: "Needs input", failed: "Error", running: "Working", waiting: "Waiting", attention: "Unread reply" } as const;
/** Paseo's sidebar dot colours (statusDot* in its theme); plugin themes carry only the softer status* tones. */
const DOTS = {
  light: { needs_input: "#b37824", failed: "#f12e2f", running: "#268ae0", attention: "#299f51" },
  dark: { needs_input: "#db932e", failed: "#f7796d", running: "#5caaf6", attention: "#35c264" },
} as const;

function isDark(hex: string) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex);
  return !!m && 0.299 * parseInt(m[1]!, 16) + 0.587 * parseInt(m[2]!, 16) + 0.114 * parseInt(m[3]!, 16) < 128;
}

/** Paseo's running mark: a dot with a quarter arc turning around it. */
function StatusRing({ color, halo }: { color: string; halo: string }) {
  const turn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    // 27 positions a turn, as Paseo does, so a long run does not redraw the window every frame.
    const loop = Animated.loop(
      Animated.timing(turn, { toValue: 1, duration: 900, easing: (t) => Math.floor(t * 27) / 27, useNativeDriver: Platform.OS !== "web" }),
    );
    loop.start();
    return () => loop.stop();
  }, [turn]);
  const circle = { position: "absolute" as const, width: 12, height: 12, borderRadius: 6, borderWidth: 1.5 };
  return (
    <View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: halo, alignItems: "center", justifyContent: "center" }}>
      <View style={{ ...circle, borderColor: color, opacity: 0.3 }} />
      <Animated.View style={{ ...circle, borderColor: "transparent", borderTopColor: color, opacity: 0.9, transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) }] }} />
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
    </View>
  );
}

/** The bot's status on its icon's bottom-right corner, drawn like Paseo's project badge. Nothing when idle. */
function StatusBadge({ bucket, colors }: { bucket: Bucket; colors: Colors }) {
  if (bucket === "done") return null;
  const dark = isDark(colors.surface0);
  const color = DOTS[dark ? "dark" : "light"][bucket === "waiting" ? "running" : bucket];
  // A ring of sidebar colour separates the badge from the icon art (the sidebar is surface2 in light themes).
  const halo = dark ? colors.surface0 : colors.surface2;
  if (bucket === "running") {
    return (
      <View accessibilityRole="progressbar" accessibilityLabel={LABELS.running} style={{ position: "absolute", right: -5, bottom: -5 }}>
        <StatusRing color={color} halo={halo} />
      </View>
    );
  }
  if (bucket === "waiting") {
    // The running ring's 14pt knockout, so the mark sits where the running ring does.
    return (
      <View
        accessible
        accessibilityLabel={LABELS.waiting}
        style={{ position: "absolute", right: -5, bottom: -5, width: 14, height: 14, borderRadius: 7, backgroundColor: halo, alignItems: "center", justifyContent: "center" }}
      >
        <Icon icon={{ svg: waitingRingSvg(color) }} size={10} />
      </View>
    );
  }
  return (
    <View
      accessible
      accessibilityLabel={LABELS[bucket]}
      style={{ position: "absolute", right: -4, bottom: -4, width: 12, height: 12, borderRadius: 6, backgroundColor: halo, alignItems: "center", justifyContent: "center" }}
    >
      {bucket === "needs_input" ? (
        <View style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: color, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: colors.surface0, fontSize: 9, lineHeight: 12, fontWeight: "700" }}>!</Text>
        </View>
      ) : (
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
      )}
    </View>
  );
}

function BotRow({ wsRef, hostLabel, colors, open }: {
  wsRef: WorkspaceRef;
  /** Set when the listed bots span several hosts. */
  hostLabel: string | null;
  colors: Colors;
  open: (params: Record<string, string>) => void;
}) {
  const bot = useWorkspace(wsRef, (ws) => ({ name: ws.title ?? ws.name, meta: botMetaOf(ws.metadata), svg: botIconOf(ws.metadata), projectId: ws.projectId }));
  const mainAgentId = bot?.meta?.mainAgentId ?? "";
  // The client store holds no archived agents, so a main missing here is not live: the host makes one.
  const [main] = useAgents({ hosts: [wsRef.hostId], where: (a) => a.id === mainAgentId });
  // Everything the bot runs (the main, side chats, Slack chats and workers in its workspace, schedule runs in
  // their own workspaces of the bot's project), read from Paseo's own workspace status, which alone sees pending
  // permissions.
  const groups = useWorkspaces({
    hosts: [wsRef.hostId],
    where: (ws) => ws.projectId === bot?.projectId && !ws.archivingAt && !ws.background,
    groupBy: (ws) => ws.indicator,
  });
  const ids = new Set(groups.flatMap((g) => g.items.map((ref) => ref.id)));
  // Unread finishes, minus those already seen elsewhere: workers report to the chat that started them, and a
  // channel plugin marks a chat whose last reply it delivered (homebot-channels: Slack) with `homebotDelivered`.
  const [unread] = useAgents({
    hosts: [wsRef.hostId],
    where: (a) =>
      ids.has(a.workspaceId) && !a.background && !a.parentAgentId && a.requiresAttention && a.attentionReason === "finished" && a.metadata.homebotDelivered !== true,
  });
  const bucket = badgeBucket(groups.filter((g) => g.items.length > 0).map((g) => g.key), !!unread);
  const svg = bot?.svg ?? null;
  // A new component when the status changes: the row draws the icon at its own size, the badge rides on it.
  const RowIcon = useMemo(
    () =>
      function RowIcon({ size, color }: PluginIconProps) {
        return (
          <View style={{ width: size, height: size }}>
            {svg ? <Icon icon={{ svg }} size={size} /> : <Icon name="Bot" size={size} color={color} />}
            <StatusBadge bucket={bucket} colors={colors} />
          </View>
        );
      },
    [svg, bucket, colors],
  );
  if (!bot?.meta) return null;
  const { botId } = bot.meta;
  return (
    <SidebarRow
      id={wsRef.key}
      icon={RowIcon}
      label={hostLabel ? `${bot.name} · ${hostLabel}` : bot.name}
      onPress={() =>
        open({ botId, hostId: wsRef.hostId, workspaceId: wsRef.id, ...(main ? { agentId: main.id } : {}) })
      }
    />
  );
}

/**
 * "Bots" and a "+" (New bot), then one row per bot of every connected host, whichever host is selected;
 * a tap opens its main chat. Icons come from each bot workspace's metadata; mounting asks the selected
 * host to refresh its own (bot.sync).
 */
export function BotsSection({ theme, host, openScreen }: PluginSidebarItemProps) {
  const c = theme.colors;
  const bots = useWorkspaces({
    where: (ws) => !ws.archivingAt && botMetaOf(ws.metadata) !== null,
    orderBy: (a, b) => (a.title ?? a.name).localeCompare(b.title ?? b.name),
  });
  const hosts = useHosts();
  const sync = useRpc(botSyncRpc);
  useQuery({ queryKey: ["homebot.sync", host.id], queryFn: () => sync({}), staleTime: 60_000 });
  const manyHosts = new Set(bots.map((ref) => ref.hostId)).size > 1;
  const labelOf = (hostId: string) => hosts.find((h) => h.serverId === hostId)?.label ?? hostId;
  const open = (params: Record<string, string>) => openScreen({ screenId: "open-chat", params });
  return (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", minHeight: 28, paddingLeft: 16, paddingRight: 12 }}>
        <Text style={{ flex: 1, color: c.foregroundMuted, fontSize: 12, lineHeight: 16 }}>Bots</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="New bot"
          hitSlop={8}
          onPress={() => openScreen({ screenId: "bot-form", params: { mode: "new" } })}
          style={({ pressed }) => ({ width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 6, backgroundColor: pressed ? c.surface2 : "transparent" })}
        >
          <Icon name="Plus" size={14} color={c.foregroundMuted} />
        </Pressable>
      </View>
      {bots.map((ref) => (
        <BotRow key={ref.key} wsRef={ref} hostLabel={manyHosts ? labelOf(ref.hostId) : null} colors={c} open={open} />
      ))}
      <OrphanCleanupModal
        key={host.id}
        colors={c}
        onOpenAgent={(agentId, botId) => open({ botId, agentId, hostId: host.id })}
      />
    </>
  );
}

/**
 * Sidebar items cannot navigate to an agent; screens can. The row opens this screen on the selected host.
 * Like any workspace, a bot opens at the tab last focused in its workspace on this client. A bot on another
 * host always opens its workspace that way, since layouts and plugin RPCs reach only the selected host. A
 * bot on this host whose workspace has no focused tab here opens its live main chat, made first
 * (ensureMain) when there is none.
 */
export function OpenChatScreen({ theme, host, params, navigation }: PluginScreenProps) {
  const openMain = useRpc(botOpenMainRpc);
  const [error, setError] = useState("");
  const { botId, agentId, workspaceId } = params;
  const serverId = params.hostId || host.id;
  // Layouts are read on the plugin's host only.
  const hasTab = useWorkspaceLayout(serverId === host.id ? workspaceId ?? "" : "", (s) => s.focusedTabId !== null);
  useEffect(() => {
    if (!navigation || !botId) return;
    if (workspaceId && (hasTab || serverId !== host.id)) {
      navigation.openWorkspace({ workspaceId, serverId });
      return;
    }
    let live = true;
    (agentId ? Promise.resolve({ agentId }) : openMain({ botId }))
      .then((main) => live && navigation.openAgent({ agentId: main.agentId, serverId }))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
    // Once per bot and main: `navigation` and the RPC function are not stable across renders.
  }, [botId, agentId, serverId]);
  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: error ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: 13 }}>
        {error || "Opening the main chat…"}
      </Text>
    </View>
  );
}

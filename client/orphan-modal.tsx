import { type PluginHostProps, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type OrphanCleanupPrompt,
  type OrphanSubagent,
  orphanArchiveRpc,
  orphanDismissRpc,
  orphanPromptsSub,
  orphanRestoreRpc,
} from "../shared/rpc";

type Colors = PluginHostProps["theme"]["colors"];

const EMPTY_INPUT = {};

function statusDotColor(c: Colors, s: OrphanSubagent) {
  if (s.running) return c.accent;
  if (s.status === "error") return c.statusDanger;
  return c.foregroundMuted;
}

function statusLabel(s: OrphanSubagent) {
  if (s.running) return "Running";
  if (s.status === "error") return "Error";
  if (s.status === "closed") return "Closed";
  return "Idle";
}

function shortenPath(cwd: string) {
  return cwd.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

function Pill({ label, color, borderColor }: { label: string; color: string; borderColor: string }) {
  return (
    <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, borderWidth: 1, borderColor }}>
      <Text style={{ color, fontSize: 11, fontWeight: "500" }}>{label}</Text>
    </View>
  );
}

function SubagentRow({ subagent, colors, borderTop }: { subagent: OrphanSubagent; colors: Colors; borderTop: boolean }) {
  const where = subagent.workspaceName
    ? `${subagent.workspaceName} · ${shortenPath(subagent.cwd)}`
    : shortenPath(subagent.cwd);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
        ...(borderTop ? { borderTopWidth: 1, borderTopColor: colors.border } : {}),
      }}
    >
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: statusDotColor(colors, subagent) }} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, fontWeight: "500" }}>
          {subagent.title}
        </Text>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {`${statusLabel(subagent)} · ${where}`}
        </Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {subagent.running ? <Pill label="Running" color={colors.accent} borderColor={colors.accent} /> : null}
        {subagent.humanTouched ? <Pill label="Human reply" color={colors.statusWarning} borderColor={colors.statusWarning} /> : null}
      </View>
    </View>
  );
}

/**
 * Always-mounted modal listening for post-archive orphan subagent prompts on the selected host.
 * Syncs across all connected clients: resolving or dismissing on one client closes it everywhere.
 */
export function OrphanCleanupModal({
  colors,
  onOpenAgent,
}: {
  colors: Colors;
  onOpenAgent?: (agentId: string, botId: string) => void;
}) {
  const [prompts, setPrompts] = useState<OrphanCleanupPrompt[]>([]);
  const [busy, setBusy] = useState<null | "archive" | "archive-idle" | "restore" | "dismiss">(null);
  const [error, setError] = useState<string | null>(null);

  const archive = useRpc(orphanArchiveRpc);
  const restore = useRpc(orphanRestoreRpc);
  const dismiss = useRpc(orphanDismissRpc);

  useSubscription(orphanPromptsSub, EMPTY_INPUT, (event) => {
    setPrompts(event.prompts);
  });

  const prompt = prompts[0] ?? null;
  const promptId = prompt?.id ?? null;
  useEffect(() => {
    setError(null);
    setBusy(null);
  }, [promptId]);

  if (!prompt) return null;

  const total = prompt.subagents.length;
  const safeIds = prompt.subagents.filter((s) => !s.running && !s.humanTouched).map((s) => s.id);
  const flaggedCount = total - safeIds.length;
  const hasSplit = flaggedCount > 0 && safeIds.length > 0;

  const runAction = async (kind: NonNullable<typeof busy>, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const dropLocal = (id: string) => setPrompts((prev) => prev.filter((p) => p.id !== id));

  const handleArchive = (agentIds?: string[]) =>
    void runAction(agentIds ? "archive-idle" : "archive", async () => {
      const res = await archive({ promptId: prompt.id, ...(agentIds ? { agentIds } : {}) });
      if (res.failed.length > 0) {
        setError(`Could not archive ${res.failed.length} subagent${res.failed.length === 1 ? "" : "s"}: ${res.failed[0]!.error}`);
      } else {
        dropLocal(prompt.id);
      }
    });

  const handleRestore = () =>
    void runAction("restore", async () => {
      const res = await restore({ promptId: prompt.id });
      dropLocal(prompt.id);
      onOpenAgent?.(res.agentId, prompt.botId);
    });

  const handleDismiss = () =>
    void runAction("dismiss", async () => {
      await dismiss({ promptId: prompt.id });
      dropLocal(prompt.id);
    });

  const button = { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 7 };
  const outline = [button, { borderWidth: 1, borderColor: colors.border }, busy && { opacity: 0.5 }];
  const primary = [button, { backgroundColor: colors.accent }, busy && { opacity: 0.5 }];

  const noun = total === 1 ? "subagent" : "subagents";
  const title = `Clean up ${total} leftover ${noun}?`;

  return (
    <Modal
      title={title}
      icon={<Icon name="GitBranch" size={16} color={colors.foreground} />}
      open
      onOpenChange={(open) => {
        if (!open && !busy) handleDismiss();
      }}
    >
      <Modal.Content>
        <Text style={{ color: colors.foreground, fontSize: 14, lineHeight: 20 }}>
          {`"${prompt.archivedAgentTitle}" (${prompt.botName}) was archived, leaving ${total} unarchived ${noun} in other workspaces.`}
          {prompts.length > 1 ? ` (1 of ${prompts.length} pending)` : ""}
        </Text>

        <View
          style={{
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 8,
            backgroundColor: colors.surface1,
            overflow: "hidden",
          }}
        >
          {prompt.subagents.map((s, i) => (
            <SubagentRow key={s.id} subagent={s} colors={colors} borderTop={i > 0} />
          ))}
        </View>

        {flaggedCount > 0 ? (
          <Text style={{ color: colors.statusWarning, fontSize: 12, lineHeight: 17 }}>
            {flaggedCount === 1 ? "1 subagent is still running or has a human reply." : `${flaggedCount} subagents are still running or have human replies.`}
          </Text>
        ) : null}

        {error ? <Text style={{ color: colors.statusDanger, fontSize: 12, lineHeight: 17 }}>{error}</Text> : null}

        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
          <Pressable accessibilityRole="button" disabled={!!busy} onPress={handleDismiss} style={outline}>
            <Text style={{ color: colors.foreground, fontSize: 13 }}>{busy === "dismiss" ? "Dismissing…" : "Keep"}</Text>
          </Pressable>

          <Pressable accessibilityRole="button" disabled={!!busy} onPress={handleRestore} style={outline}>
            <Text style={{ color: colors.foreground, fontSize: 13 }}>
              {busy === "restore" ? "Restoring…" : "Restore & ask bot"}
            </Text>
          </Pressable>

          {hasSplit ? (
            <>
              <Pressable accessibilityRole="button" disabled={!!busy} onPress={() => handleArchive()} style={outline}>
                <Text style={{ color: colors.foreground, fontSize: 13 }}>
                  {busy === "archive" ? "Archiving…" : `Archive all (${total})`}
                </Text>
              </Pressable>
              <Pressable accessibilityRole="button" disabled={!!busy} onPress={() => handleArchive(safeIds)} style={primary}>
                <Text style={{ color: colors.accentForeground, fontSize: 13 }}>
                  {busy === "archive-idle" ? "Archiving…" : `Archive idle (${safeIds.length})`}
                </Text>
              </Pressable>
            </>
          ) : (
            <Pressable
              accessibilityRole="button"
              disabled={!!busy}
              onPress={() => handleArchive()}
              style={flaggedCount > 0 ? outline : primary}
            >
              <Text style={{ color: flaggedCount > 0 ? colors.statusDanger : colors.accentForeground, fontSize: 13 }}>
                {busy === "archive" ? "Archiving…" : total === 1 ? "Archive subagent" : `Archive all (${total})`}
              </Text>
            </Pressable>
          )}
        </View>
      </Modal.Content>
    </Modal>
  );
}

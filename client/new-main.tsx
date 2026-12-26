import type { PluginPaseoApi, PluginSurfaceProps, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { Icon, Modal, SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { botMetaOf } from "../shared/rpc";
import { homebotPrefs } from "../shared/settings";

/**
 * Shows a bot's main chat in its workspace. It takes focus only while the user is still on the chat it
 * replaces (`from`) or on no tab; a user who moved on, say to a side chat, gets the tab in the background.
 */
export function showChat(layout: PluginWorkspaceLayout, agentId: string, from?: string | null) {
  const state = layout.get();
  const focused = state.tabs.find((t) => t.id === state.focusedTabId);
  const stay = focused && !(focused.panelId === "paseo/agent" && focused.params.agentId === from);
  layout.open({ panelId: "paseo/agent", params: { agentId } }, { intent: stay ? "background" : "reveal" });
}

/**
 * The host rotates the main in the background (after the old main's save turn for /newmain save); wait until the
 * workspace names a different main, then show it. Gives up quietly after 5 minutes (a failure
 * already raises a notification).
 */
export async function followNewMain(paseo: PluginPaseoApi, layout: PluginWorkspaceLayout, workspaceId: string, oldMainId: string | null) {
  const end = Date.now() + 5 * 60_000;
  while (Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const ws = await paseo.workspaces.ref(workspaceId).refresh().catch(() => null);
    const mainId = botMetaOf(ws?.metadata)?.mainAgentId;
    if (mainId && mainId !== oldMainId) return showChat(layout, mainId, oldMainId);
  }
}

type Colors = PluginSurfaceProps["theme"]["colors"];

/** Asks before the Bot panel's New starts a fresh main chat; "Don't ask again" turns the preference off. */
export function ConfirmNewMain({ open, onOpenChange, onConfirm, colors }: { open: boolean; onOpenChange: (open: boolean) => void; onConfirm: () => void; colors: Colors }) {
  const prefs = useSettings(homebotPrefs);
  const [dontAsk, setDontAsk] = useState(false);
  const confirm = () => {
    if (dontAsk && prefs.status === "ready") void prefs.save({ ...prefs.values, confirmNewMain: false }, prefs.revision);
    onOpenChange(false);
    onConfirm();
  };
  const text = { color: colors.foreground, fontSize: 14, lineHeight: 20 };
  const button = { paddingHorizontal: 14, paddingVertical: 7, borderRadius: 7 };
  return (
    <Modal title="Start a new main chat?" icon={<Icon name="MessageCirclePlus" size={16} color={colors.foreground} />} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <Text style={text}>
          The current main chat is archived (find it in History) and a fresh one starts from the bot's soul and memory. Tonight's memory tidy-up still reads the old chat. Channel chats and side chats are not affected.
        </Text>
        <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: dontAsk }} onPress={() => setDontAsk(!dontAsk)} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name={dontAsk ? "SquareCheck" : "Square"} size={16} color={dontAsk ? colors.accent : colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>Don't ask again (Settings › Plugins › Homebot)</Text>
        </Pressable>
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Pressable accessibilityRole="button" onPress={() => onOpenChange(false)} style={[button, { borderWidth: 1, borderColor: colors.border }]}>
            <Text style={{ color: colors.foreground, fontSize: 14 }}>Cancel</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={confirm} style={[button, { backgroundColor: colors.accent }]}>
            <Text style={{ color: colors.accentForeground, fontSize: 14 }}>Start new chat</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Settings › Plugins › Homebot. */
export function PrefsScreen(_props: PluginSurfaceProps) {
  const prefs = useSettings(homebotPrefs);
  const ready = prefs.status === "ready";
  return (
    <SettingsSection title="Bots">
      <SettingsCard>
        <SettingsSwitch
          label="Confirm before starting a new main chat"
          hint="Asks before the Bot panel's New button. /newmain never asks."
          error={prefs.status === "error" || prefs.status === "invalid" ? prefs.error : prefs.saveError}
          value={ready ? prefs.values.confirmNewMain : true}
          disabled={!ready || prefs.saving}
          onValueChange={(confirmNewMain) => ready && void prefs.save({ ...prefs.values, confirmNewMain }, prefs.revision)}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

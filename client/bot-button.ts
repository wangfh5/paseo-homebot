import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { z } from "zod";
import { botIconOf, botMetaOf } from "../shared/rpc";

/**
 * The panel reads its bot from the workspace. The param is required only because Paseo lists every panel that
 * opens without params in every workspace's "+" menu, bot or not.
 */
export const botPanelParams = z.object({ botId: z.string() });

/** Keeps a button with the bot's icon, which opens the Bot panel in the Explorer, in the header of each of this host's bot workspaces. */
export function addBotButtons(client: PluginClientContext) {
  const buttons = new Map<string, { botId: string; svg: string | null; button: PluginButtonRegistration }>();
  let stopped = false;
  let release = () => {};
  const remove = (workspaceId: string) => {
    buttons.get(workspaceId)?.button.remove();
    buttons.delete(workspaceId);
  };
  // Also runs on every status change of a workspace, so it leaves a button that is already right alone.
  const sync = (ws: { id: string; metadata?: unknown }) => {
    const botId = botMetaOf(ws.metadata)?.botId;
    const svg = botIconOf(ws.metadata);
    const old = buttons.get(ws.id);
    if (old?.botId === botId && (!old || old.svg === svg)) return;
    remove(ws.id);
    if (!botId) return;
    const button = client.addHeaderButton({
      id: "bot",
      workspaceId: ws.id,
      button: {
        title: "Open Bot panel",
        // Every id in the icon starts with the bot id (scopeIds). On the web the sidebar's copy, hidden when the
        // sidebar is, would take over this one's gradient, so these get a prefix of their own, of the same length.
        icon: svg ? { svg: svg.replaceAll(`${botId}-`, `h${botId.slice(1)}-`) } : "Bot",
        behavior: {
          kind: "action",
          onPress: () => {
            client.workspaceLayout(ws.id).open({ panelId: "bot", params: { botId } }, { placement: { type: "explorer" } });
          },
        },
      },
    });
    buttons.set(ws.id, { botId, svg, button });
  };
  client.paseo.workspaces
    .list({ subscribe: {}, page: { limit: 200 } })
    .then(({ subscription }) => {
      release = () => void subscription.release();
      if (stopped) return release();
      subscription.subscribe({
        // Sent again after a reconnect.
        snapshot: ({ entries }) => {
          const live = new Set(entries.map((ws) => ws.id));
          for (const id of [...buttons.keys()]) if (!live.has(id)) remove(id);
          entries.forEach(sync);
        },
        update: (message) => {
          if (message.type !== "workspace_update") return;
          if (message.payload.kind === "remove") remove(message.payload.id);
          else sync(message.payload.workspace);
        },
      });
    })
    .catch((error) => {
      if (!stopped) console.error("Homebot could not follow workspaces for its Bot buttons", error);
    });
  return () => {
    stopped = true;
    release();
    for (const id of [...buttons.keys()]) remove(id);
  };
}

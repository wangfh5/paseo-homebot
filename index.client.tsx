import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BotPanel } from "./client/panel";
import { BotFormScreen } from "./client/screens";
import { BotsSection, OpenChatScreen } from "./client/sidebar";
import { botMetaOf, botNewMainRpc } from "./shared/rpc";

function botOf(metadata: unknown, what: string) {
  const hb = botMetaOf(metadata);
  if (!hb) throw new Error(`Not a bot ${what}`);
  return hb;
}

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addSidebarHeaderItem({ id: "bots", title: "Bots", Component: BotsSection }),
    client.addScreen({ id: "open-chat", title: "Bot", Component: OpenChatScreen }),
    client.addWorkspacePanel({ id: "bot", title: "Bot", icon: "Bot", locations: ["explorer"], Component: BotPanel }),
    client.addScreen({
      id: "bot-form",
      // One form for both ways; its switch can change the way after the screen opened.
      title: "New bot",
      Component: BotFormScreen,
    }),
    client.addCommandCenterItem({
      id: "new-bot",
      title: "New bot…",
      icon: "Bot",
      keywords: ["create", "bot"],
      context: "global",
      onSelect: ({ openScreen }) => openScreen({ screenId: "bot-form", params: { mode: "new" } }),
    }),
    client.addCommandCenterItem({
      id: "adopt-bot",
      title: "Adopt folder as bot…",
      icon: "FolderInput",
      keywords: ["bot", "import", "migrate"],
      context: "global",
      onSelect: ({ openScreen }) => openScreen({ screenId: "bot-form", params: { mode: "adopt" } }),
    }),
    client.addCommandCenterItem({
      id: "new-main",
      title: "New main chat",
      icon: "MessageCirclePlus",
      keywords: ["bot", "newmain"],
      context: "workspace",
      onSelect: async ({ workspace, rpc }) => {
        await rpc(botNewMainRpc, { botId: botOf(workspace.metadata, "workspace").botId });
      },
    }),
    client.addSlashCommand({
      name: "newmain",
      description: "Start a fresh main chat for this bot; \"force\" rotates even while workers run",
      argumentHint: "[force]",
      context: "agent",
      onSubmit: async ({ agent, rpc, args }) => {
        const force = args.trim() === "force";
        if (!force && args.trim()) throw new Error("Usage: /newmain [force]");
        await rpc(botNewMainRpc, { botId: botOf(agent.metadata, "chat").botId, force });
      },
    }),
  ];
  return () => removers.forEach((remove) => remove());
}

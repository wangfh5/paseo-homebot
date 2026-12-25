import type { PluginClientContext } from "@getpaseo/plugin/client";
import { addBotButtons, botPanelParams } from "./client/bot-button";
import { followNewMain, PrefsScreen } from "./client/new-main";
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
    client.addSettingsScreen({ id: "preferences", title: "Bots", icon: "Bot", Component: PrefsScreen }),
    client.addWorkspacePanel({ id: "bot", title: "Bot", icon: "Bot", locations: ["explorer"], params: botPanelParams, Component: BotPanel }),
    addBotButtons(client),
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
      onSelect: async ({ workspace, rpc, paseo, workspaceLayout }) => {
        const hb = botOf(workspace.metadata, "workspace");
        await rpc(botNewMainRpc, { botId: hb.botId });
        void followNewMain(paseo, workspaceLayout, workspace.id, hb.mainAgentId ?? null);
      },
    }),
    client.addSlashCommand({
      name: "newmain",
      description: "Start a fresh main chat for this bot; \"save\" has the old one save to memory first, \"force\" rotates even while workers run",
      argumentHint: "[save] [force]",
      context: "agent",
      onSubmit: async ({ agent, workspace, rpc, args, paseo, workspaceLayout }) => {
        const words = args.trim().split(/\s+/).filter(Boolean);
        if (words.some((w) => w !== "save" && w !== "force")) throw new Error("Usage: /newmain [save] [force]");
        await rpc(botNewMainRpc, { botId: botOf(agent.metadata, "chat").botId, flush: words.includes("save"), force: words.includes("force") });
        void followNewMain(paseo, workspaceLayout, workspace.id, botMetaOf(workspace.metadata)?.mainAgentId ?? null);
      },
    }),
  ];
  return () => removers.forEach((remove) => remove());
}

import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { adoptBot, createBot, ensureMain, newMain, retireBot, setNotifications, syncBots } from "./server/bots";
import { registerHooks } from "./server/hooks";
import { botAdoptRpc, botCreateRpc, botNewMainRpc, botOpenMainRpc, botRetireRpc, botSyncRpc } from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  setNotifications(server.notifications);

  // A new bot's icon reaches its workspace at once, so every client draws it.
  const sync = (paseo: PluginHandlerContext["paseo"]) => void syncBots(paseo).catch((error) => console.error("[homebot] sync failed:", String(error)));
  server.handle(botCreateRpc, async (input, { paseo }) => {
    const created = await createBot(paseo, input);
    sync(paseo);
    return created;
  });
  server.handle(botAdoptRpc, async (input, { paseo }) => {
    const adopted = await adoptBot(paseo, input);
    sync(paseo);
    return adopted;
  });
  server.handle(botNewMainRpc, async ({ botId, flush, force }, { paseo }) => newMain(paseo, botId, flush ?? true, force));
  server.handle(botOpenMainRpc, async ({ botId }, { paseo }) => ({ agentId: await ensureMain(paseo, botId) }));
  server.handle(botSyncRpc, async (_input, { paseo }) => (await syncBots(paseo), { ok: true as const }));
  server.handle(botRetireRpc, async ({ botId }, { paseo }) => retireBot(paseo, botId));

  registerHooks(server);
  return () => {};
}

import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  adoptBot,
  botChannels,
  botMain,
  createBot,
  ensureMain,
  findBot,
  listProviderModels,
  listProviderModes,
  listProfiles,
  listProviders,
  newMain,
  retireBot,
  setBotChannels,
  setBotMain,
  setNotifications,
  syncBots,
} from "./server/bots";
import { capture, closeSelfConnection, selfConnectSoon } from "./server/handle";
import { registerHooks } from "./server/hooks";
import { withLastingPaseo } from "./server/lasting-paseo";
import {
  clearOrphans,
  dismissOrphanPrompt,
  restoreAndCleanupOrphans,
  setOrphanNotifications,
  watchOrphanPrompts,
} from "./server/orphans";
import { botSchedules, reconcile, scheduleAction, scheduleRuns, setScheduleFollow, setScheduleHarness, startScheduleSync } from "./server/schedules";
import { setTidy, startTidyTimer, tidyHistory, tidyNow, tidyRestructure, tidyStatus, tidyUndo } from "./server/tidy";
import {
  botAdoptRpc,
  botChannelsRpc,
  botCreateRpc,
  botMainRpc,
  botNewMainRpc,
  botOpenMainRpc,
  botRetireRpc,
  botScheduleActionRpc,
  botScheduleRunsRpc,
  botScheduleFollowRpc,
  botScheduleHarnessRpc,
  botSchedulesRpc,
  botSetChannelsRpc,
  botSetMainRpc,
  botSyncRpc,
  modelsRpc,
  modesRpc,
  orphanDismissRpc,
  orphanPromptsSub,
  orphanRestoreRpc,
  profilesRpc,
  providersRpc,
  tidyHistoryRpc,
  tidyNowRpc,
  tidyRestructureRpc,
  tidySetRpc,
  tidyStatusRpc,
  tidyUndoRpc,
} from "./shared/rpc";
import { homebotPrefs } from "./shared/settings";

export default function contribute(host: PluginServerContext) {
  const server = withLastingPaseo(host);
  setNotifications(server.notifications);
  setOrphanNotifications(server.notifications);
  // Read only by the app (the Bot panel's confirm step); registered so the host stores it.
  server.registerSettings(homebotPrefs);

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
  server.handle(botNewMainRpc, async ({ botId, flush, force }, { paseo }) => newMain(paseo, botId, flush ?? false, force));
  server.handle(botOpenMainRpc, async ({ botId }, { paseo }) => ({ agentId: await ensureMain(paseo, botId) }));
  server.handle(botSyncRpc, async (_input, { paseo }) => (await syncBots(paseo), { ok: true as const }));
  server.handle(botRetireRpc, async ({ botId }, { paseo }) => retireBot(paseo, botId));
  server.handle(providersRpc, async (_input, { paseo }) => listProviders(paseo));
  server.handle(modelsRpc, async ({ provider }, { paseo }) => listProviderModels(paseo, provider));
  server.handle(modesRpc, async ({ provider }, { paseo }) => listProviderModes(paseo, provider));
  server.handle(profilesRpc, async (_input, { paseo }) => listProfiles(paseo));
  server.handle(botMainRpc, async ({ botId }, { paseo }) => botMain(paseo, botId));
  server.handle(botSetMainRpc, async ({ botId, provider, model, thinking, modeId }, { paseo }) => {
    const saved = await setBotMain(paseo, botId, provider, model, thinking ?? null, modeId);
    // Followed schedules take the new harness now; a failure here does not undo the saved main.
    try {
      const { rows } = await reconcile(paseo, (await findBot(paseo, botId)).meta.home);
      return { ...saved, followed: rows.filter((r) => r.follow).length };
    } catch (error) {
      console.error("[homebot] schedule sync after main change failed:", String(error));
      return saved;
    }
  });
  server.handle(botSchedulesRpc, async ({ botId }, { paseo }) => (capture(paseo), botSchedules(paseo, botId)));
  server.handle(botScheduleFollowRpc, async ({ botId, scheduleId, follow }, { paseo }) => setScheduleFollow(paseo, botId, scheduleId, follow));
  server.handle(botScheduleHarnessRpc, async ({ botId, scheduleId, ...harness }, { paseo }) => setScheduleHarness(paseo, botId, scheduleId, harness));
  server.handle(botScheduleRunsRpc, async ({ botId, scheduleId, limit }, { paseo }) => scheduleRuns(paseo, botId, scheduleId, limit));
  server.handle(botScheduleActionRpc, async ({ botId, scheduleId, action }, { paseo }) => scheduleAction(paseo, botId, scheduleId, action));
  server.handle(botChannelsRpc, async ({ botId }, { paseo }) => botChannels(paseo, botId));
  server.handle(botSetChannelsRpc, async ({ botId, archiveAfterHours }, { paseo }) => setBotChannels(paseo, botId, archiveAfterHours));

  // Memory tidy-up: the Bot panel's calls, and a timer that needs a Paseo handle outside any call.
  const homeOf = async (paseo: PluginHandlerContext["paseo"], botId: string) => (capture(paseo), (await findBot(paseo, botId)).meta.home);
  server.handle(tidyStatusRpc, async ({ botId }, { paseo }) => tidyStatus(botId, await homeOf(paseo, botId)));
  server.handle(tidyHistoryRpc, async ({ botId }, { paseo }) => tidyHistory(botId, await homeOf(paseo, botId)));
  server.handle(tidyNowRpc, async ({ botId }, { paseo }) => tidyNow(paseo, botId, await homeOf(paseo, botId)));
  server.handle(tidyRestructureRpc, async ({ botId }, { paseo }) => tidyRestructure(paseo, botId, await homeOf(paseo, botId)));
  server.handle(tidyUndoRpc, async ({ botId, rowId }, { paseo }) => tidyUndo(paseo, botId, await homeOf(paseo, botId), rowId));
  server.handle(tidySetRpc, async ({ botId, ...patch }, { paseo }) => setTidy(botId, await homeOf(paseo, botId), patch));

  // Post-archive orphan subagent cleanup: watch stream and user actions.
  server.handle(orphanPromptsSub, (input, context) => watchOrphanPrompts(input, context));
  server.handle(orphanRestoreRpc, async ({ promptId }, { paseo }) => restoreAndCleanupOrphans(paseo, promptId));
  server.handle(orphanDismissRpc, ({ promptId }) => dismissOrphanPrompt(promptId));

  const stopTidy = startTidyTimer();
  const stopSchedules = startScheduleSync();
  selfConnectSoon(() => true);

  registerHooks(server);
  return () => {
    stopTidy();
    stopSchedules();
    clearOrphans();
    closeSelfConnection();
  };
}

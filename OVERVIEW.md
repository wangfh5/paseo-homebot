# Homebot

**A bot is a Paseo workspace with a memory.** Homebot keeps the plugin small by using Paseo’s own chats, history, permissions, notifications, schedules and workers. Your harness loads instructions and skills. Homebot groups the chats by bot and maintains a shared Markdown memory across chats and models.

Concretely, a bot is a home folder plus a Paseo workspace titled with the bot's name and labelled `bot`; the folder's `icon.svg` is its icon. The workspace holds one current main chat and any side chats you open in it. The main chat runs on Claude Code, Codex, pi or Antigravity; other Paseo providers can be picked but are untested.

## How it works

The harness reads the bot's soul and skills straight from the home folder: `AGENTS.md` links to `SOUL.md` and skills live in `.agents/skills/`, which Codex, pi and Antigravity load on their own; for Claude Code, `CLAUDE.md` imports `SOUL.md` and `.claude/skills` links to the same skills. Memory is `memory/MEMORY.md`: Claude Code loads it as its auto memory, and homebot adds it to the rules note of a chat on any other harness. Paseo supplies chats, history, notifications, workers and schedules. Homebot only adds what neither covers:

- It tags every chat in a bot home, from any provider, as belonging to that bot: main, side, worker or scheduled run, including chats opened with the native New chat button, the CLI, a schedule or another chat.
- Each time a bot chat opens, it appends a short rules note naming the bot and its home, how to treat memory, and when to hand bigger work to a Paseo worker (launched from the Paseo agent profile whose notes fit the task, set up in Settings › Host › Agent profiles, else on the main chat's own harness; started with Paseo's `create_agent` tool; the result comes back to the chat when the worker finishes). A `## Delegation` section in `SOUL.md` replaces the default delegation rules.
- Use `/newmain` to replace the main chat. The previous conversation stays in Paseo History. If workers are still running, Homebot lists them and pauses the switch.

## How memory carries over

Suppose you tell a side chat to put action items first in weekly reports. A tidy-up can save that preference in `memory/MEMORY.md`. A fresh main chat can then read it even if you switch models. Each index line holds one dated fact, with details in `memory/<topic>.md`. Orca bots and Claude Code auto memory share this layout.

Open **Bot → Memory** to control two independent tasks. Times are local to the bot’s host.

- **Chat tidy-up** starts after 3 AM by default when the bot is idle and has new conversations. It reads your messages and the bot’s replies in main, side and Slack chats, excluding workers and scheduled runs. Choose weekly instead or select **Tidy now**. Expand **Last run** for the summary, changed files and index diff.
- **Structure review** examines existing memory on Sundays from 5 AM. It can make up to three adjustments, such as splitting mixed topics, merging small files or repairing links. Select **Review now** to run it manually. **Suggestions** come from a local file scan that needs no model call, so they can appear before the first review.
- **History** keeps the last 15 changes across both tasks. **Restore** returns memory files to the snapshot before a selected change and can overwrite later edits. Each restore saves a snapshot of its own. The running log in `memory/tidy-log.md` records restores and stays intact.

Both tasks work on a temporary copy. Homebot checks paths, file sizes and concurrent edits before applying changes. Structure review also traces facts across files. A few unmatched facts produce warnings in History. Too many block the update.

## Using it

- **Bots** lists bots across connected hosts. Select a bot to return to its last active tab. Use **+** to create a folder or adopt an existing one.
- New bot ("+" or the Command Center) asks for a name, an icon (robot, cat, owl or ghost on one of six gradients; without a chosen colour one is picked from the bot id), the main chat's model (a picker drawn like Paseo's: search, harnesses on the left, their models on the right, older models folded; any provider this host has ready; Claude's default model by default) and thinking level and a parent folder, and creates a home under `~/Bots/<name>` and its workspace. Replace `icon.svg` later, or ask the bot to draw one. The form's "Existing folder" tab (or Command Center "Adopt folder as bot…") turns an existing folder into a bot, or brings a bot home copied from another host back to life. "New bot…" refuses a folder that already has files in it; adopt that folder instead.
- In a bot workspace: "New main chat" in the Command Center, or `/newmain` in any bot chat. The old main is archived without a farewell turn (the nightly tidy-up still reads it); `/newmain save` first has it save anything durable to memory, and `/newmain force` rotates even while workers run. Paseo 0.19.1 cannot hide Command Center items per workspace, so it also appears elsewhere and answers "Not a bot workspace".
- The **Bot** panel in Explorer lists chats, schedules, recent scheduled runs and memory controls. **Main chat harness** takes effect with the next main chat, and at once for schedules set to follow it. Install [Homebot Channels](https://github.com/wangfh5/paseo-homebot-channels) for Slack. **Auto-archive channel chats** defaults to three idle days and can be adjusted or disabled. Manually opened side chats are unaffected.
- Recurring work: create a Paseo schedule with the bot home as its working folder, on any of the harnesses above. Each run is a fresh chat that knows the bot's soul and memory and is archived when it ends; a run with nothing to report replies `NO_REPLY`.
- The Bot panel's **Schedules** section lists those schedules with cadence, next run, state and harness, and can pause, resume or run one now. A schedule either **follows the main chat** or is **Custom**. Following, it gets the main chat's provider, model and thinking level written into the Paseo schedule, in the provider's unattended mode (Claude's Bypass, Codex's and Antigravity's Full access; the main chat's mode for a provider that marks none), so Paseo's schedule page shows what will run. Custom keeps its own harness, edited in the panel with the same model picker plus a mode choice. A followed schedule edited elsewhere turns Custom and is not overwritten. A schedule seen for the first time follows only if it already matches, so nothing changes when you install or update.

## Setup and limits

- Requires Paseo 0.19.1 or later and a configured provider. Chats and memory tasks use your chosen model provider, which may receive instructions, skills, memory files and recent conversations. Homebot stores scheduler state in `.homebot/tidy.json`, change records and snapshots in `.homebot/changes/`, and the harness it last saw or wrote per schedule in `.homebot/schedules.json`; `homebot.json`'s `customSchedules` lists the schedules that keep their own harness.
- Keep a bot home on one host. It must not live under a Claude Code scratchpad folder, where Claude Code ignores `CLAUDE.md`.
- New mains use `main.provider` (default `claude`; `codex`, `pi`, `antigravity` work too), `main.model` (default: the model Paseo marks as that provider's default) and `main.modeId` (default `auto` for Claude, else the provider's default; dropped for a provider without modes) and `main.thinkingOptionId` (the thinking level; default: the model's own; dropped for a model without levels) from the home's `homebot.json`. Ids must be ones Paseo lists; otherwise `/newmain` fails and keeps the current main. Workers and Slack chats follow the main's provider, model, mode and thinking level; the tidy-up its provider, model and thinking level.
- The template asks before any edit to `SOUL.md` and allows Paseo's `create_agent` and `list_profiles` tools, but Claude Code honours those allow lines only once the folder is trusted (open it once in Claude Code); until then each new worker asks for approval. Never let the bot approve its workers' permissions; Paseo forwards those requests to the bot chat.
- Paseo shows its own "Agent finished" notice for every schedule run, even a silent `NO_REPLY` one, so prefer sparse cadences.
- Retiring a bot archives its workspace and chats; the folder and the bot's schedules are left untouched.
- The plugin SDK has no schedule calls, so Homebot opens a client connection to its own daemon for them. It syncs followed schedules when the main chat harness is saved, at start, every 10 minutes and when the panel lists them. Prompt, cadence and deletion stay in Paseo's schedule page, which plugins cannot open; the panel shows each schedule's id.

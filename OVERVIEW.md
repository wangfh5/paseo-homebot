# Homebot

Homebot turns a folder into a personal bot that lives in Paseo. A bot is a plain folder (its home) plus a Paseo workspace titled with the bot's name and labelled `bot`; the folder's `icon.svg`, picked when you create the bot, is its icon. The workspace holds one current main chat, always Claude, and any side chats you open in it.

## How it works

Claude Code supplies the bot's soul, memory and skills straight from the home folder: `CLAUDE.md` imports `SOUL.md`, auto memory is kept in `memory/`, and skills live in `.claude/skills/`. Paseo supplies chats, history, notifications, workers and schedules. Homebot only adds what neither covers:

- It tags every Claude chat in a bot home as belonging to that bot: main, side, worker or scheduled run, including chats opened with the native New chat button, the CLI, a schedule or another chat. Codex and other providers in the home stay ordinary chats.
- Each time a bot chat opens, it appends a short rules note naming the bot and its home, how to treat memory, and when to hand bigger work to a Paseo worker (started with Paseo's `create_agent` tool; the result comes back to the chat when the worker finishes). A `## Delegation` section in `SOUL.md` replaces the default delegation rules.
- It replaces the main chat on request. The old main is asked to save anything durable to memory, then archived; its history stays readable. It refuses while the main still has running workers (including ones waiting on a backgrounded command, or that finished in the last 10 seconds and whose result is still on its way), because archiving the main would archive them too, and names them.

## Using it

- Sidebar: the Bots section at the top lists the bots of every connected host, whichever host is selected (each name gets its host when bots span several hosts), with their icon and a status badge like Paseo's own: a turning ring while any of the bot's chats, workers or schedule runs works, an alert when one waits for permission, a red dot after an error, and a green dot for an unread reply (workers and chats whose reply a channel plugin already delivered, such as Slack, don't count). Tap a bot to open its main chat (one is created if it has none; for a bot on another host with no live main, its workspace opens instead); "+" opens the bot form (New folder or Existing folder). Hide bot workspaces from the workspace list with Paseo's label filter on `bot`.
- New bot ("+" or the Command Center) asks for a name, an icon (robot, cat, owl or ghost on one of six gradients; without a chosen colour one is picked from the bot id) and a parent folder, and creates a home under `~/Bots/<name>` and its workspace. Replace `icon.svg` later, or ask the bot to draw one. The form's "Existing folder" tab (or Command Center "Adopt folder as bot…") turns an existing folder into a bot, or brings a bot home copied from another host back to life. "New bot…" refuses a folder that already has files in it; adopt that folder instead.
- In a bot workspace: "New main chat" in the Command Center, or `/newmain` in any bot chat (`/newmain force` rotates even while workers run). Paseo 0.19.1 cannot hide Command Center items per workspace, so it also appears elsewhere and answers "Not a bot workspace".
- The Bot panel (the "+" menu of the right-hand Explorer in a bot workspace) lists the main and side chats and the latest scheduled runs, shows the home, and has New main chat, Slack… (opens the `homebot-channels` Slack tab beside it; says so when that plugin is not on the host) and Retire bot.
- Recurring work: create a Paseo schedule with the bot home as its working folder and Claude as provider. Each run is a fresh chat that knows the bot's soul and memory and is archived when it ends; a run with nothing to report replies `NO_REPLY`.

## Setup and limits

- Requires Paseo 0.19.1 or later with the Claude provider. Homebot has no settings, stores nothing outside the home folder and Paseo's own metadata, and sends nothing anywhere.
- Keep a bot home on one host. It must not live under a Claude Code scratchpad folder, where Claude Code ignores `CLAUDE.md`.
- New mains use `main.model` from the home's `homebot.json` (it must be a Claude model id Paseo lists; otherwise `/newmain` fails and keeps the current main), or Paseo's default Claude model when it is not set, in mode `main.modeId` (default `auto`, Paseo's Auto mode).
- The template asks before any edit to `SOUL.md` and allows Paseo's `create_agent` tool, but Claude Code honours that allow line only once the folder is trusted (open it once in Claude Code); until then each new worker asks for approval. Never let the bot approve its workers' permissions; Paseo forwards those requests to the bot chat.
- Paseo shows its own "Agent finished" notice for every schedule run, even a silent `NO_REPLY` one, so prefer sparse cadences.
- Retiring a bot archives its workspace and chats; the folder and the bot's schedules are left untouched.

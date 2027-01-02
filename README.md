# paseo-homebot

**A personal bot is a [Paseo](https://paseo.sh) workspace with a memory.** Homebot keeps the design deliberately small. Paseo runs the agents, chats, workers and schedules. Your harness reads the bot’s instructions and skills. Homebot ties them to one folder and adds shared Markdown memory that survives a change of model or a fresh chat.

[Overview](OVERVIEW.md) · [中文概览](OVERVIEW.zh-CN.md) · [Implementation notes](docs/DESIGN.md)

![Your bot is just a folder: SOUL.md is who it is, .agents/skills what it can do, memory what it knows, homebot.json its model and settings](assets/promo/1-folder.png)

## What stays native

Open a side chat, approve a tool call, or schedule a morning briefing with the same controls you use in any Paseo workspace. Paseo handles history, notifications and permissions. Homebot adds a Bots sidebar and a Bot panel (press the bot's icon in its workspace's header) so you can find those chats and choose the main chat’s harness.

Try `/newmain` after switching from Claude Code to Codex, pi or Antigravity. The new chat starts with the same `SOUL.md`, skills and memory index. The previous conversation stays in Paseo History. For Slack or Feishu, install the optional [Homebot Channels](https://github.com/wangfh5/paseo-homebot-channels) plugin.

![A bot workspace: the Bots sidebar, a chat, and the Bot panel with its chats, schedules and memory](assets/promo/2-workspace.png)

## Install

Requires Paseo 0.20.0 or later with the harness the bot's main chat uses (Claude Code by default) signed in on the host. Plugins are trusted, unsandboxed code, and must be enabled on the target daemon (`"pluginsEnabled": true` in its `config.json`, then `paseo daemon reload`).

```sh
paseo plugin install git:wangfh5/paseo-homebot                     # local daemon, follows main
paseo plugin install git:wangfh5/paseo-homebot --host <host:port>  # or another host
paseo plugin ls                                                    # homebot: running
```

Paseo compiles the TypeScript itself: no build step and no runtime npm dependencies. Then press "+" next to Bots in the sidebar.

![Name it, pick a face: the New bot form with a name, model, thinking level, icon and parent folder](assets/promo/6-new-bot.png)

Select a bot under **Bots** on the left. In the **Bot** panel on the right, open **Main chat harness** to choose a model, thinking level and mode for the next main chat.

The first row, **Profile**, lists this host's Paseo agent profiles (Settings › Host › Agent profiles) and None, each with its icon, name and what it sets ("Claude · Opus 5.5 · Auto mode · Medium"). Picking one fills Model, Thinking and Mode in one go, and **Save** writes those values; the bot keeps no link to the profile, so editing or deleting the profile later changes nothing, and a home copied to a host without that profile still runs. The row shows the profile the three rows exactly match, else None, and follows any edit to them; the Bot panel names the matching profile too. Only a profile's provider, model, mode and thinking level apply: its provider options and system prompt are ignored. Profiles whose provider is not available on this host are left out, and the row is hidden when none is left.

![Paseo workspace with the Bots sidebar, the Main chat harness sheet (Profile, Model, Thinking, Mode) and the Bot panel with its Schedules](assets/harness.png)

## What Homebot adds to memory

Open `memory/MEMORY.md` in Files to see what carries across chats. Each dated line records a fact or points to a topic file you can edit. Orca bots and Claude Code auto memory use the same index-and-topics layout.

![A bot's files beside a chat: skills, the memory index with its topic files, and SOUL.md](assets/bot-files.png)

- **Chat tidy-up** reads recent conversations and saves durable facts and preferences. Expand **Last run** to see the summary and index diff.
- **Structure review** looks at existing notes on Sundays. It can split mixed topics, merge small files and repair links. Suggestions come from a local scan and are visible even before the first review.
- **Memory → History** shows changes from both tasks. Restore returns the memory files to a previous snapshot and can overwrite newer edits. The log keeps the restore entry.

![Tell it once: a preference mentioned to Claude is saved to memory by the chat tidy-up, and a later Codex chat follows it](assets/promo/3-memory.png)

<p align="center"><a href="assets/memory-panel.png"><img src="assets/memory-panel.png" alt="Memory section of the Bot panel: the last tidy-up with its summary and MEMORY.md diff, and the weekly structure review with its suggestions" width="480"></a></p>

## Layout

```mermaid
flowchart LR
  subgraph Home["Bot home: a folder you own"]
    direction TB
    S["SOUL.md / AGENTS.md"]
    K[".agents/skills/"]
    M["memory/MEMORY.md + topic files"]
    J["homebot.json"]
  end
  H{{"Claude Code · Codex · pi · Antigravity"}}
  subgraph Paseo["Paseo (native)"]
    direction TB
    W["Bot workspace"] --> Main["Main chat"]
    W --> Side["Side chats"]
    W --> Wk["Workers (agent profiles)"]
    W --> Sch["Scheduled runs"]
  end
  Home -- "read at every chat" --> H --> Paseo
  P["Homebot"] -. "organizes chats" .-> W
  P -. "tidies and reviews" .-> M
  C["homebot-channels (optional): Slack, Feishu"] -. "adds channel chats" .-> W
```

| Path | What |
| --- | --- |
| `index.server.ts` | registers the RPCs and hooks |
| `server/home.ts` | `homebot.json` validation, path guards, template seeding with undo |
| `server/templates.ts` | home templates (`CLAUDE.md`, `SOUL.md`, `.claude/settings.json`, `.gitignore`); `server/home.ts` adds the `AGENTS.md` and `.claude/skills` links |
| `server/bots.ts` | create, adopt, `ensureMain`, new main (rotation and its live-worker guard), retire, per-bot lock, sidebar icons |
| `server/schedules.ts` | the bot's Paseo schedules: follow the main harness or keep a custom one, through a client of the plugin's own daemon |
| `server/hooks.ts` | create, open, create-after and archive hooks, all wrapped by `safe()`; the rules note |
| `shared/rpc.ts` | RPC contracts and the `metadata.homebot` shape |
| `shared/icon.ts` | the `icon.svg` generator (4 glyphs × 6 gradients), shared by the form preview and the seeding |
| `index.client.tsx`, `client/` | Bots sidebar section and its open-chat screen, Bot panel, Command Center items, `/newmain`, the New bot / Adopt form screen, the harness and model picker, the Profile row |

A bot home:

```
<home>/
  homebot.json                 # {homebot:1, id:"b_<uuid>", name, main:{provider?, model?, modeId?, thinkingOptionId?}, tidyUp?, restructure?, channels?, customSchedules?}; older bots may also carry emoji
  CLAUDE.md  SOUL.md  memory/MEMORY.md  .gitignore  icon.svg   # icon.svg: the bot's icon, replace freely
  AGENTS.md -> SOUL.md         # the soul for Codex, pi, Antigravity
  .claude/settings.json        # ask before editing SOUL.md or AGENTS.md; allow mcp__paseo__create_agent and list_profiles
  .claude/settings.local.json  # host-local autoMemoryDirectory
  .agents/skills/              # skills, read by Codex, pi, Antigravity
  .claude/skills -> ../.agents/skills   # the same skills for Claude Code; adopt moves an existing .claude/skills folder
  .homebot/tidy.json           # scheduler state (gitignored)
  .homebot/changes/            # recent change records and snapshots (gitignored)
  .homebot/schedules.json      # per schedule, the harness Homebot last saw or wrote (gitignored)
  memory/tidy-log.md           # ongoing record of changes and restores
```

## Recurring work

Use a Paseo new-agent schedule whose working folder (`--cwd`) is the bot home itself; a run in a subfolder of the home is an ordinary agent without `SOUL.md` or the bot rules. Each run is a fresh chat that knows the soul, skills and memory, gets its own workspace, and is archived when it ends; the Bot panel lists the schedules with their recent runs. Each schedule picks its own provider: `--provider codex/<model>` or `pi/<model>` works as well as Claude.

```bash
paseo schedule create --name my-bot-morning --cwd ~/Bots/my-bot --provider claude/<model> --mode auto \
  --cron "0 9 * * *" --timezone Europe/London "Check what is new in my reading list and summarise it."
```

The **Schedules** section of the Bot panel shows one row per schedule: provider icon, name, cadence and next run ("Daily 08:00 · next in 21h"), its last five runs as dots, newest on the right (green done, red failed, grey running; hover or long-press one for its date and result), and buttons to pause (‖) or resume (▷) and to run now (↻, asks once more before it starts). **History (n)** in the section header lists every run, newest first, 20 at a time: schedule, time, result, duration and the first line of the reply, with chips to show one schedule. Runs belong to their schedule by id, so a renamed schedule keeps its history and a deleted one takes its runs with it. A finished one-off schedule leaves the list and lives on in History. Tapping a run there opens its chat; the chat was archived when the run ended, and Paseo has no read-only view of an archived chat, so it shows Paseo's page for it, whose **Unarchive** shows the conversation. Tapping a row opens its harness sheet. Each schedule either **follows the main chat** or keeps a **Custom** harness, marked by a small Custom tag:

- **Follow main chat** (the default for a schedule set up like the main chat): Homebot writes the main chat's provider, model and thinking level into the stored Paseo schedule, with the provider's unattended mode (the one Paseo flags `isUnattended`: Claude's Bypass, Codex's and Antigravity's Full access; the main chat's mode for a provider that flags none). It does so when you save **Main chat harness**, at plugin start, every 10 minutes and whenever the panel loads the list, so Paseo's own schedule page always shows what will run.
- **Custom**: the schedule keeps its own harness. In a schedule's sheet, the **Follow main chat** switch sits above the model picker, thinking level and Mode select. While it is on they are greyed out and show the follow target; turned off they become editable, starting from what they showed, with the same Profile row as **Main chat harness** above them. Nothing is written until **Save**, which covers both the switch and the pickers; closing the sheet discards unsaved changes. Saving with the switch off and unchanged pickers only stops following, and writes nothing to Paseo.
- A followed schedule edited elsewhere (Paseo's schedule page, the CLI, a chat with Paseo's tools) no longer matches what Homebot last wrote; it turns Custom and is never overwritten.
- A schedule Homebot sees for the first time follows only if it already runs as a followed one would (an unset model or thinking level counts as the default Paseo lists); otherwise it starts Custom. So turning this on changes no schedule.

![It works while you are away: schedules with their recent runs, and the schedule history, newest first, with chips to filter by schedule](assets/promo/5-schedules.png)

Custom schedule ids are kept in `homebot.json` as `customSchedules`; delete an id there to make that schedule follow again. Paseo's plugin SDK has no schedule calls, so the plugin opens one client connection to its own daemon (as its self-connection does) for listing, updating, pausing, resuming and running schedules; Paseo's CLI and MCP tools cannot set a schedule's thinking level, this connection can. Prompt, cadence and deletion stay in Paseo's schedule page or CLI; plugins cannot open that page, so a schedule's id is shown to find it there.

Pass a mode that does not stop for approval: `--mode auto` for Claude (without it a run waits in Paseo at every permission prompt), `auto` or `full-access` for Codex; pi has no modes. A pi run has no MCP unless pi's MCP adapter is installed, so it cannot use `slack_send` or `feishu_send`. A run with nothing to say replies `NO_REPLY`, but Paseo still shows its "Agent finished" notice, so keep cadences sparse. Retiring a bot does not delete its schedules. `/newmain save` likewise raises an "Agent finished" notice for the old main's save turn, next to "New main chat ready".

## Migrating an Orca bot

Before the block below deletes it, fold any rules from Orca's `AGENTS.md` worth keeping into the copy's `SOUL.md` (create it if missing; adopt keeps an existing one).

```bash
SLUG=my-bot; H=~/Bots/$SLUG                     # not in a synced folder or a Claude scratchpad
mkdir -p ~/Bots && cp -R ~/.orca/bots/$SLUG "$H" && cd "$H"
rm AGENTS.md CLAUDE.md bot.json                  # Orca's own files; adopt writes CLAUDE.md
rm -rf .claude/skills .agents                    # Orca's links back into ~/.orca
mkdir -p memory .claude && mv MEMORY.md memory/MEMORY.md
mkdir -p .agents && mv skills .agents/skills    # adopt links .claude/skills to it
```

1. In Paseo, the Bots "+" > Existing folder (or Command Center > "Adopt folder as bot…") > `~/Bots/<slug>`. To choose the harness or model, set `main.provider` (default `claude`) and `main.model` in the new `homebot.json` to ids Paseo lists, then `/newmain`; an unlisted id makes `/newmain` fail with a notification and keeps the current main.
2. Ask the bot: "Reshape memory/MEMORY.md into the index-and-topics format shared by Orca and Claude Code: one short dated line per fact, details in topic files in memory/. Keep every fact."
3. Recreate Orca's scheduled jobs by hand with `paseo schedule create --cwd ~/Bots/<slug> …` as above.
4. To let the bot start workers without asking each time, run `claude` once in the home and accept the trust dialog; Claude Code ignores the template's `permissions.allow` in an untrusted folder.

Leave `~/.orca` as it is until the new bot has proven itself.

## Migrating from Hermes (or any other agent)

Create a new bot, then ask it: "Read `~/.hermes` (persona, memory, skills). Fold the persona into `SOUL.md`, turn memory into dated lines in `memory/MEMORY.md` with details in topic files, and copy skills worth keeping into `.agents/skills/`. Show me what you dropped." Keep the old folder until the bot has proven itself.

## Develop

```bash
npm install
npm run typecheck
npm test                     # memory tidy-up (staging, validation, restore, scheduling), schedules following the main chat
node test/tidy-it.mjs        # tidy-up in an isolated daemon on claude-haiku-4-5-20251001 (paseo CLI on PATH, Claude signed in; ~1 min)
rg -n "document\.|window\.|localStorage|navigator\.|<[a-z]+[ >]|className=|onClick=" client/   # client audit: no hits
```

Test only in an isolated daemon, never in `~/.paseo`. Dictation is off in its config because a fresh home would otherwise download a 482 MB speech model:

```bash
H=/path/to/scratch/dhome            # not under ~/.paseo
mkdir -p $H && cat > $H/config.json <<'EOF'
{ "daemon": { "listen": "127.0.0.1:6951", "relay": { "enabled": false } }, "pluginsEnabled": true, "features": { "webUi": { "enabled": true }, "dictation": { "enabled": false } } }
EOF
env -i HOME=$HOME USER=$USER PATH="$(dirname "$(command -v paseo)"):$(dirname "$(command -v node)"):$(dirname "$(command -v claude)"):/usr/bin:/bin" paseo daemon start --home $H
p() { env -u PASEO_HOME -u PASEO_AGENT_ID -u PASEO_AGENT_CWD -u PASEO_WORKSPACE_ID paseo --host 127.0.0.1:6951 "$@"; }
p plugin install "$PWD"
p plugin ls                          # homebot: running
```

The web app is then at `http://127.0.0.1:6951/`. Put test bot homes in a temp folder such as `/tmp/homebot-it-*` (Claude Code ignores `CLAUDE.md` under a Claude scratchpad).

After a source edit: `npm run typecheck && p plugin reload homebot`.

UI check, after a change in `client/` (the automated tests do not render the UI). In that web app, open each screen you changed and:

- hover, open and close its menus and modals: nothing should flicker or shift;
- compare spacing, dividers and button sizes with the rows around it;
- repeat at phone width (about 390 px);
- attach screenshots of both widths to the PR.

## License

[MIT](LICENSE). The memory tidy-up is ported from [Orca](https://github.com/stablyai/orca) (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

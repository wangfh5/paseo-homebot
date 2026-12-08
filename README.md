# paseo-homebot

A [Paseo](https://paseo.sh) plugin (id `homebot`) for persistent personal bots. A bot is a folder you own (its home: soul, skills and memory in plain files) plus a Paseo workspace with one main chat, listed in a Bots section at the top of the sidebar. The main chat runs on Claude Code, Codex, pi or Antigravity; other Paseo providers can be picked but are untested.

![Bots sidebar and Bot workspace panel](assets/bot-workspace.png)

## Design

- **The folder is the bot.** Soul (`SOUL.md`, linked as `AGENTS.md`), skills (`.agents/skills`) and memory (`memory/MEMORY.md`) are plain files in a folder you can edit, put under git, copy to another host and adopt there.
- **Paseo does the rest.** Chats, history, workers, schedules and notifications are Paseo's own; workers launch from Paseo agent profiles, recurring work is a Paseo schedule. The plugin only fills the gaps: it tags bot chats, adds a short rules note when one opens, swaps the main chat on request, and draws the sidebar section and the Bot panel.
- **Memory is the one piece it builds.** A nightly tidy-up, ported from Orca, keeps `MEMORY.md` short and current. Its format is Claude Code's auto memory (one dated fact per line, details in topic files); Claude Code loads it itself, other harnesses get it in the rules note.
- **Channels are optional.** Slack lives in a separate plugin, [homebot-channels](https://github.com/wangfh5/paseo-homebot-channels), layered on top.

```mermaid
flowchart LR
  subgraph Home["Bot home: a folder you own"]
    direction TB
    S["SOUL.md / AGENTS.md"]
    K[".agents/skills/"]
    M["memory/MEMORY.md"]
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
  P["homebot: tags and rules note, new main chat, nightly memory tidy-up, sidebar and Bot panel"] -. "fills gaps" .-> Paseo
  P -. "tidies" .-> M
  C["homebot-channels (optional): Slack"] -. "adds Slack chats" .-> W
```

[OVERVIEW.md](OVERVIEW.md) describes what it does in detail; the design as built is in [docs/DESIGN.md](docs/DESIGN.md).

![Main chat harness picker](assets/harness.png)

## Install

Requires Paseo 0.19.1 or later with the harness the bot's main chat uses (Claude Code by default) signed in on the host. Plugins are trusted, unsandboxed code, and must be enabled on the target daemon (`"pluginsEnabled": true` in its `config.json`, then `paseo daemon reload`).

```sh
paseo plugin install git:wangfh5/paseo-homebot                     # local daemon, follows main
paseo plugin install git:wangfh5/paseo-homebot --host <host:port>  # or another host
paseo plugin ls                                                    # homebot: running
```

Paseo compiles the TypeScript itself: no build step and no runtime npm dependencies. Then press "+" next to Bots in the sidebar.

## Layout

| Path | What |
| --- | --- |
| `index.server.ts` | registers the RPCs and hooks |
| `server/home.ts` | `homebot.json` validation, path guards, template seeding with undo |
| `server/templates.ts` | home templates (`CLAUDE.md`, `SOUL.md`, `.claude/settings.json`, `.gitignore`); `server/home.ts` adds the `AGENTS.md` and `.claude/skills` links |
| `server/bots.ts` | create, adopt, `ensureMain`, new main (rotation and its live-worker guard), retire, per-bot lock, sidebar icons |
| `server/hooks.ts` | create, open, create-after and archive hooks, all wrapped by `safe()`; the rules note |
| `shared/rpc.ts` | RPC contracts and the `metadata.homebot` shape |
| `shared/icon.ts` | the `icon.svg` generator (4 glyphs × 6 gradients), shared by the form preview and the seeding |
| `index.client.tsx`, `client/` | Bots sidebar section and its open-chat screen, Bot panel, Command Center items, `/newmain`, the New bot / Adopt form screen, the harness and model picker |

A bot home:

```
<home>/
  homebot.json                 # {homebot:1, id:"b_<uuid>", name, main:{provider?, model?, modeId?, thinkingOptionId?}, tidyUp?:{on, since?}}; older bots may also carry emoji
  CLAUDE.md  SOUL.md  memory/MEMORY.md  .gitignore  icon.svg   # icon.svg: the bot's icon, replace freely
  AGENTS.md -> SOUL.md         # the soul for Codex, pi, Antigravity
  .claude/settings.json        # ask before editing SOUL.md or AGENTS.md; allow mcp__paseo__create_agent and list_profiles
  .claude/settings.local.json  # host-local autoMemoryDirectory
  .agents/skills/              # skills, read by Codex, pi, Antigravity
  .claude/skills -> ../.agents/skills   # the same skills for Claude Code; adopt moves an existing .claude/skills folder
  .homebot/tidy.json           # memory tidy-up state and history (gitignored)
```

## Recurring work

Use a Paseo new-agent schedule whose working folder (`--cwd`) is the bot home itself; a run in a subfolder of the home is an ordinary agent without `SOUL.md` or the bot rules. Each run is a fresh chat that knows the soul, skills and memory, gets its own workspace, and is archived when it ends; the Bot panel lists recent runs. Each schedule picks its own provider: `--provider codex/<model>` or `pi/<model>` works as well as Claude.

```bash
paseo schedule create --name my-bot-morning --cwd ~/Bots/my-bot --provider claude/<model> --mode auto \
  --cron "0 9 * * *" --timezone Europe/London "Check what is new in my reading list and summarise it."
```

Pass a mode that does not stop for approval: `--mode auto` for Claude (without it a run waits in Paseo at every permission prompt), `auto` or `full-access` for Codex; pi has no modes. A pi run has no MCP unless pi's MCP adapter is installed, so it cannot post to Slack with `slack_send`. A run with nothing to say replies `NO_REPLY`, but Paseo still shows its "Agent finished" notice, so keep cadences sparse. Retiring a bot does not delete its schedules. `/newmain save` likewise raises an "Agent finished" notice for the old main's save turn, next to "New main chat ready".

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
2. Ask the bot: "Reshape memory/MEMORY.md into Claude Code's auto-memory index format: one line per entry linking a topic file in memory/, details in topic files with frontmatter. Keep every fact."
3. Recreate Orca's scheduled jobs by hand with `paseo schedule create --cwd ~/Bots/<slug> …` as above.
4. To let the bot start workers without asking each time, run `claude` once in the home and accept the trust dialog; Claude Code ignores the template's `permissions.allow` in an untrusted folder.

Leave `~/.orca` as it is until the new bot has proven itself.

## Develop

```bash
npm install
npm run typecheck
npm test                     # memory tidy-up: draft checks, apply, undo, schedule
node test/tidy-it.mjs        # tidy-up in an isolated daemon on claude-haiku-4-5 (paseo CLI on PATH, Claude signed in; ~1 min)
rg -n "document\.|window\.|localStorage|navigator\.|<[a-z]+[ >]|className=|onClick=" client/   # client audit: no hits
```

Test only in an isolated daemon, never in `~/.paseo`:

```bash
H=/path/to/scratch/dhome            # not under ~/.paseo
mkdir -p $H && cat > $H/config.json <<'EOF'
{ "daemon": { "listen": "127.0.0.1:6951", "relay": { "enabled": false } }, "pluginsEnabled": true, "features": { "webUi": { "enabled": true } } }
EOF
env -i HOME=$HOME USER=$USER PATH="$(dirname "$(command -v paseo)"):$(dirname "$(command -v node)"):$(dirname "$(command -v claude)"):/usr/bin:/bin" paseo daemon start --home $H
p() { env -u PASEO_HOME -u PASEO_AGENT_ID -u PASEO_AGENT_CWD -u PASEO_WORKSPACE_ID paseo --host 127.0.0.1:6951 "$@"; }
p plugin install "$PWD"
p plugin ls                          # homebot: running
```

The web app is then at `http://127.0.0.1:6951/`. Put test bot homes in a temp folder such as `/tmp/homebot-it-*` (Claude Code ignores `CLAUDE.md` under a Claude scratchpad).

After a source edit: `npm run typecheck && p plugin reload homebot`.

## License

[MIT](LICENSE). The memory tidy-up is ported from [Orca](https://github.com/stablyai/orca) (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

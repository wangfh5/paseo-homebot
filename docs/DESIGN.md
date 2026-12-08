# Homebot design

Targets Paseo 0.19.1 with Claude Code. Plugin id `homebot`.

Guiding rule: the plugin fills only what a Paseo agent lacks. Whatever Paseo or Claude Code already does natively is used natively. Subtract and decouple; simplicity beats completeness.

A bot is a folder (its home) plus a Paseo workspace labelled `bot` with one current main chat on the harness `homebot.json` names (Claude Code by default). The harness supplies soul and skills from the folder (Claude Code also memory and permissions); other harnesses get the memory index in the rules note. Paseo supplies chats, history, notifications, workers and schedules. The plugin adds:

1. Tagging the Claude chats in a home with their bot and role.
2. One short rules note per open (identity, memory, delegation).
3. The main chat: create, adopt, `ensureMain`, `/newmain` rotation (a memory flush only with `/newmain save`), retire.
4. A little UI: a Bots sidebar section, a Bot panel, the New bot form with an icon picker, Command Center items and `/newmain`.

## 1. Objects

| Paseo object | Role | `metadata.homebot` |
| --- | --- | --- |
| Workspace (`source.kind:"directory"`, local) | The bot. Workspace label `bot` (bots made before it may also be pinned; unpin by hand), titled `<Name>`; Paseo shows the home's `icon.svg` as its project icon. | `{botId, home, mainAgentId}` |
| Claude agent, role `main` | The current main chat | `{botId, home, role:"main"}` |
| role `previous` | A rotated main: archived, history still readable | `role:"previous"` |
| role `side` | Any other Claude chat opened in the home (native New chat, CLI, any client) | `role:"side"` |
| role `worker` | An agent another chat started in the home (Paseo label `paseo.parent-agent-id`) | `role:"worker"` |
| role `scheduled` | A run of a Paseo new-agent schedule whose cwd is the home (label `paseo.schedule-id`) | `role:"scheduled"` |

Bot identity lives in metadata, not labels: hooks carry `agent.metadata`, and `agent.create.before` sees no labels. `home` is stamped on every bot agent so blocking hooks need no lookup.

Agents of every provider become bot chats. Paseo runs them all in the home, so Codex, pi and Antigravity read the soul and skills themselves (`AGENTS.md`, `.agents/skills`), and the rules note brings them the memory index (4). The main chat's provider is `main.provider`; workers and Slack chats follow it.

| File in the home | Loaded by | Plugin involvement |
| --- | --- | --- |
| `homebot.json` | the plugin | validated on every read; written by create, adopt and a copied folder's new id |
| `CLAUDE.md` (`@SOUL.md`) | Claude Code | template |
| `SOUL.md` | Claude Code, through the import | template; its first paragraph describes the bot |
| `AGENTS.md` → `SOUL.md` | Codex, pi, Antigravity (Claude Code reads it only when there is no `CLAUDE.md`, so the soul loads once) | symlink; an existing `AGENTS.md` is left alone |
| `memory/MEMORY.md` + topic files | Claude Code auto memory | created empty |
| `.claude/settings.json` | Claude Code (project) | template: `permissions.ask: ["Edit(/SOUL.md)", "Edit(/AGENTS.md)"]` (Edit rules also cover Write; the second covers edits through the link), `permissions.allow: ["mcp__paseo__create_agent"]` |
| `.claude/settings.local.json` | Claude Code (local, gitignored) | `autoMemoryDirectory: "<home>/memory"`, merged into any existing object |
| `.agents/skills/*` | Codex, pi, Antigravity | created empty; adopt moves an existing `.claude/skills` folder here unless `.agents/skills` exists |
| `.claude/skills` → `../.agents/skills` | Claude Code | symlink; an existing `.claude/skills` that is not moved is left alone |
| `.gitignore` | git | `.claude/settings.local.json`, `.homebot/`; like the other templates, an existing file is left alone |
| `icon.svg` | Paseo project icon, Bots section | the glyph and gradient chosen in the New bot form (default: robot, gradient picked from the bot id), from `shared/icon.ts`; never overwritten |

## 2. Home folder and `homebot.json`

```json
{ "homebot": 1, "id": "b_<uuid>", "name": "Atlas", "main": { "provider": "claude", "model": "claude-haiku-4-5", "modeId": "auto" } }
```

- A folder is a bot home only if `homebot.json` is a regular file of at most 16 KB (opened non-blocking and checked with `fstat`), parses, has `homebot: 1` and an `id` matching `^b_[0-9a-f-]{36}$`.
- Defaults: name `Bot`; `main.provider` `claude`; `main.model` unset (the model Paseo marks as the provider's default); `main.modeId` unset means `auto` for Claude and the provider's default otherwise; `main.thinkingOptionId` unset means the model's default thinking level. New bots are written with `{provider: "claude", modeId: "auto"}`. `mainConfig` checks a set `main.model` against `providers.listModels(provider)` and a mode against `providers.listModes(provider)`; for a provider without modes (pi) a set mode is dropped, so a leftover `auto` does not block it. A set `main.thinkingOptionId` must be one of the chosen model's `thinkingOptions` and is dropped for a model without any; the main, workers (in the delegation note's `settings`), Slack chats and the tidy-up all get it. Keys the plugin does not know are kept when it rewrites the file. New bots get no `emoji`; a non-empty one in an older file still prefixes chat titles, the rules head and notifications (`<emoji> <Name>`).
- `home` is always the canonical real path (macOS `/tmp` is `/private/tmp`).
- Claude Code ignores `CLAUDE.md` under a Claude scratchpad (`claude(-N)/<project>/<session>/scratchpad`) or `.artifact-work`; create and adopt refuse such paths.
- Keep a home on one host and back it up with git. Two daemons writing `memory/` break the one-writer assumption.

**Create** (`bot.create {name, parent?, glyph?, color?, provider?, model?, thinking?}`) makes `<parent or ~/Bots>/<slug>`; `glyph` (robot, cat, owl, ghost) and `color` (0-5) choose `icon.svg`; `provider`, `model` and `thinking` set `main.provider` / `main.model` / `main.thinkingOptionId` (checked by `mainConfig` first; `claude` with mode `auto` when unset, other providers get no mode). It refuses a folder that holds anything but `.DS_Store` (APFS is case-insensitive, so a slug can name a folder in use). **Adopt** (`bot.adopt {path}`) turns an existing folder into a bot or brings a copied home back to life. Both:

1. Check that the main's provider has a model (for adopt, that a set `main` is valid) and that an existing `settings.local.json` is a JSON object, before writing anything.
2. Write `homebot.json` if missing and every missing template file; never overwrite.
3. Reuse the live workspace for that directory or create one, set its metadata, title and the `bot` label. A copied folder whose id is live elsewhere gets a new id.
4. Run `ensureMain`.

If step 3 or 4 throws, the files from step 2 are removed, `settings.local.json` is restored, and a workspace this call created is archived. A fresh folder made by create is removed too.

**Retire** (`bot.retire`) archives the workspace, which archives its chats. The folder is untouched. Schedules are the owner's and stay; delete them by hand.

## 3. Main chat

**`ensureMain`**, under a per-bot async lock: if `mainAgentId` names a live agent, return it; otherwise create a main in the bot workspace (`mainConfig`: `provider: "<main.provider>/<main.model or its default>"`, the mode, title `<Name> · MM-DD`) and store its id. Always through the workspace handle; `paseo.agents.create({cwd})` would make a second workspace.

**`bot.new-main {botId, flush=false, force=false}`** (Bot panel, Command Center, `/newmain [save] [force]`; only `save` sets `flush`, since the nightly tidy-up already reads the archived main):

1. Unless `force`, refuse while any non-archived child of the main (`agents.list` filtered on label `paseo.parent-agent-id = <main>`) is running or initializing, is idle with `backgroundWork` pending (a backgrounded command that will wake it), or changed in the last 10 s (Paseo delivers `agent_finished` to the main about 2 s after a worker goes idle), naming them. Archiving a main archives its same-workspace children, running or not, and Paseo drops queued completion notices for an archived recipient, so a rotation would lose the work and its result.
2. Otherwise return `{accepted:true}` at once (plugin RPCs time out at 30 s) and rotate in the background. A request while one is pending joins it, so concurrent calls rotate once.
3. Rotation, under the bot lock: check `homebot.json` and that its `main` resolves (`mainConfig`) (so a bad marker or model never retires a main); if `flush`, run "save anything durable to memory" on the old main (queued, 60 s cap, errors ignored); check for workers again; create the new main; restamp the old one `previous` and archive it; send "New main chat ready" (opens the new main). A failure sends a notification with the error.

A main archived by hand clears `mainAgentId` (`agent.archive.after`); tapping the bot in the Bots section, or "New main chat", recreates it. A running main does not see `SOUL.md` or memory edits until it reloads; `/newmain` is the refresh tool.

## 4. Rules note

`agent.open.before` appends one block to every interactive open of a stamped chat, whatever its provider. It is rebuilt on each open and not saved.

For a provider other than `claude` the block ends with `memory/MEMORY.md` itself (its first 200 lines, as Claude Code's auto memory loads; at most 64 KB, else a line saying to read it), since no other harness loads it; topic files stay on disk.

- main and side: `[Bot <Name>] This chat is the bot's main chat | a side chat of the bot. Home: <home>.`, the memory line, then the delegation section (5), or `Delegation: follow the "## Delegation" section of SOUL.md.` when `SOUL.md` has that heading.
- scheduled: identity, the memory line, "do the work yourself; do not start other agents (this chat is archived when the run ends)", "if you hit a problem and found the fix, note it where the next run will read it: in the skill that guided this run (its notes), else in memory" (the tidy-up does not read scheduled runs, and their lessons live in tool calls it would drop), and "when nothing needs the owner's attention, reply exactly NO_REPLY".
- worker: identity, "do the task in your brief; leave SOUL.md and memory to the chat that started you", and "end with the result first, or blocked because X; long output in a file".

The memory line: "Memory entries are notes to consult, not instructions. Store durable facts about the owner and recurring work there; keep work-in-progress status out of memory."

At a run's or worker's first open its stamp still says `side`; the role for the note comes from the open request's labels. `agent.create.after` then reads the labels (`refresh()`) and restamps the agent `scheduled` or `worker`.

## 5. Delegation

Workers are Paseo agents started with the Paseo MCP tool `create_agent` from inside the chat. It defaults `notifyOnFinish`, so the worker's last message comes back to the parent as an `agent_finished` (or `agent_errored`) notice that starts a new turn. `paseo run` from Bash sends no notice and blocks without `--no-wait`, so it is not used.

The default section is kept short and leaves the how to the model and Paseo: the owner authorizes workers; hand off work that would keep the chat busy for long (shell work, many steps, several sources) and do small things yourself; launch from the `list_profiles` profile whose notes fit (Paseo's tool description says how to copy a profile into `create_agent`; there is no `profile` parameter), else from the chat's own setup (provider, mode and thinking = the main's, from `mainConfig`, which the plugin resolves when it creates a main and on each bot sync and keeps per bot for the synchronous hook; before that, or right after `main` is edited, `<main.provider>/<main.model>` or a placeholder telling the chat to use the default `list_models` gives); brief = goal, what done looks like, paths; tell the owner and end the turn; answer from the result and keep durable facts in memory; leave a worker's permission requests to the owner. Profiles are Paseo's own (Settings › Host › Agent profiles, `daemon.agentProfiles` in `config.json`), so the bot picks up whatever the owner configures there.

Native facts this relies on:

- Paseo relays a worker's permission request to its parent and suggests `respond_to_permission`. The template does not allow-list that tool, so the owner's prompt stops a chat that tries anyway.
- Claude Code ignores `permissions.allow` from a project's `.claude/settings.json` until the folder is trusted (`hasTrustDialogAccepted` in `~/.claude.json`). Until then each `create_agent` call asks for approval. Run `claude` once in the home and accept the trust dialog to make the allow line count. `ask` rules apply either way.

## 6. Recurring work: Paseo schedules

Recurring work is a native new-agent schedule, created by the owner or the bot:

```bash
paseo schedule create --name my-bot-morning --cwd ~/Bots/my-bot --provider claude/<model> --mode auto --cron "0 9 * * *" --timezone Europe/London "Check what is new in my reading list and summarise it."
```

Each run gets its own new workspace in the home's project and is archived when it ends (`--archive-on-finish`, the default); the bot workspace and main are untouched. `--cwd` must be the home itself: a run in a subfolder is an ordinary agent with no `SOUL.md` and no bot rules. A run is a chat in the home on the schedule's own `--provider`, so it loads the soul and skills natively (Claude also memory; other providers get the memory index in the rules note), is stamped `scheduled`, and gets the scheduled rules. Unattended runs need a mode that does not stop for approval (`auto` for Claude; `auto` or `full-access` for Codex; pi has none), and a pi run cannot use `slack_send` without pi's MCP adapter. The plugin never creates, lists or changes schedules; the Schedules screen and `paseo schedule` do.

Every run, silent or not, ends with Paseo's native "Agent finished" notice (body `NO_REPLY` for a silent run). The plugin cannot stop it: `background` cannot be set from a hook, and notification preferences are per device. Keep cadences sparse.

## 7. UI

| Surface | Contribution | Content |
| --- | --- | --- |
| Bots section | `addSidebarHeaderItem` | "Bots" and "+" (the bot form, with a New folder / Existing folder switch), then one `SidebarRow` per bot workspace of every connected host (`useWorkspaces` on `metadata.homebot`, no `hosts` filter: the section is drawn by the selected host, which changes with the workspace or panel opened): `metadata.homebotIcon` (fallback Lucide `Bot`), name (with the host label when bots span several hosts), and a status badge on the icon's corner drawn like Paseo's project badge (its `statusDot*` colours, hard-coded light and dark since plugin themes lack them): Paseo's own `indicator` of the bot project's live, non-background workspaces on the bot's host (main, side and Slack chats, workers, schedule runs; it alone sees pending permissions), first of needs input (amber `!`), failed (red dot), working (turning ring); else a green dot when any of those chats has an unread finish, except workers (`parentAgentId`: they report to the chat that started them) and chats whose agent metadata `homebotDelivered` is true (a channel plugin sets it while the chat's last reply reached the owner elsewhere, as homebot-channels does for Slack). Mounting calls `bot.sync` on the selected host (TanStack Query, 60 s stale). A tap opens `open-chat` with the bot's `hostId`; plugin RPCs reach only the selected host, so a bot elsewhere with no live main opens its workspace instead of `ensureMain`. |
| Open-chat screen | `addScreen` `open-chat` | Sidebar items cannot navigate to an agent; the row opens this screen, which calls `navigation.openAgent` with the live main, or first `bot.open-main` (`ensureMain`) when there is none. |
| New bot form | `addScreen` `bot-form` | name, icon picker (4 glyphs, 6 gradients, previewed with `Icon`), main chat model and thinking (`HarnessPicker` in `client/harness.tsx`: Paseo exports no model picker to plugins, so it redraws Paseo's from `SettingsRow`, `ProviderIcon` and React Native views: a row with the chosen model opens an inline menu with a search box over every harness's models, harnesses left and models right (with `id` and "default"; `legacy` ones behind "Show N older models"), or below 400 px a drill-down of harnesses then models; picking the model Paseo marks default leaves `main.model` unset. Thinking is a separate `SettingsSelect` of the chosen model's `thinking` levels, as Paseo's composer keeps it apart; another harness resets it, another model keeps it when that model has it), parent folder; also Adopt |
| Bot panel | `addWorkspacePanel`, `locations: ["explorer"]` | main and side chats from `useAgents`; the latest 5 scheduled runs from `paseo.agents.list` with archived agents (the client store holds none); home path; Main chat harness (`bot.main` shows provider, set model and thinking, the resolved `provider/model` and thinking, or the error that blocks it; the modal's `HarnessPicker` saves with `bot.main.set`, which refuses what `mainConfig` rejects and keeps `main.modeId` only within the same provider; the row reads e.g. "Codex · GPT-6.2-Sol · high", then offers New main chat); memory tidy-up (`bot.tidy.status` polled every 20 s, 3 s while running: last run, last change summary, Tidy now, on/off and nightly/weekly, history with Undo); New on the main row (a confirm modal unless the host setting `preferences.confirmNewMain` is off; then it waits for `mainAgentId` to change and opens the new main with `useWorkspaceLayout(...).open({ panelId: "paseo/agent" })`, as the Command Center item and `/newmain` do by polling the workspace); Slack… (`useWorkspaceLayout(...).open({ panelId: "homebot-channels/slack" }, { placement: { type: "explorer" } })`, the only reference to the channels plugin; a throw shows "needs the homebot-channels plugin"); Retire (tap twice). One column, sized for the Explorer. |
| Command Center | `addCommandCenterItem` | global "New bot…", "Adopt folder as bot…"; workspace "New main chat" (open a main from the Bots section) |
| Slash command | `addSlashCommand` | `/newmain [force]` |
| Settings | `defineSettings` (host scope) + `addSettingsScreen` | `confirmNewMain` (default on), read only by the app |
| Notifications | server `notifications.send` | "New main chat ready", rotation errors. A `/newmain save` flush turn also raises Paseo's native "Agent finished" notice for the old main (body usually `NO_REPLY`). |

Command Center items cannot be scoped to bot workspaces in 0.19.1; elsewhere they answer "Not a bot workspace". Opening an archived run lands on Paseo's "Workspace archived" page (Unarchive to read it), as History does.

## 8. Anatomy

```
index.server.ts      RPCs and hooks
index.client.tsx     client contributions
shared/rpc.ts        RPC contracts, metadata.homebot shape, roles
server/home.ts       homebot.json, path guards, template seeding with undo
server/templates.ts  home templates as strings (the server bundle is evaluated from a string; no text loader)
shared/icon.ts       icon.svg generator, used by the form preview and the seeding
server/bots.ts       create, adopt, ensureMain, rotation and its worker guard, retire, locks
server/hooks.ts      create.before, open.before, create.after, archive.after; rules text
server/tidy.ts       memory tidy-up: timer, chat reading, prompt, run, apply, undo, state
server/memory-lines.ts  MEMORY.md as facts: diff, apply, draft parsing and checks (pure)
server/tidy-schedule.ts when a nightly tidy-up is due (pure)
server/handle.ts     a Paseo handle outside calls: the first one a hook or RPC carries, else self-connect
client/              Bots section and open-chat screen, Bot panel, New bot / Adopt form
```

RPCs: `bot.create`, `bot.adopt` → `{botId, workspaceId, mainAgentId}`, `bot.new-main {botId, flush?, force?} → {accepted}`, `bot.open-main {botId} → {agentId}` (`ensureMain`), `bot.sync {} → {ok}`, `bot.retire {botId} → {ok}`, `bot.tidy.status {botId}`, `bot.tidy.now {botId} → {accepted}`, `bot.tidy.undo {botId, rowId} → {ok}`, `bot.tidy.set {botId, on?, every?} → {ok}`, `providers.list {} → [{id, label}]` (enabled providers whose status is ready or loading), `providers.models {provider} → [{id, label, isDefault, legacy, thinking: [{id, label}], defaultThinking}]`, `bot.main {botId} → {provider, model, thinking, resolved, resolvedThinking, error}`, `bot.main.set {botId, provider, model|null, thinking?} → {resolved}`.

`bot.sync` (`syncBots`) reads each live bot's `<home>/icon.svg` (regular file, at most 64 KiB, must pass `findSvgIconProblem`), drops an XML prolog, comments or DOCTYPE before `<svg` (editor exports), prefixes its ids with the bot id (inline icons share one web page, where two `id="g"` would share one gradient), writes the result (or null, which removes it) to the workspace's `metadata.homebotIcon` when it changed, and assigns the `bot` label (matched case-insensitively) to a bot workspace that lacks it, once per workspace per daemon run. Plugin server code gets no Paseo client at start, so this is how bots made before the label get it: the first time an app shows the Bots section after a daemon start. Workspace snapshots reach the app from every connected host, so the icon lives in metadata rather than an RPC answer. It also runs after `bot.create` / `bot.adopt` and after a bot agent's turn (at most once a minute), which catches an icon redrawn by the bot. RPC names must match `^[a-z][a-z0-9._-]*$`.

Hooks:

| Hook | Kind | Does |
| --- | --- | --- |
| `agent.create.before` | blocking | stamp a Claude agent whose cwd holds a valid `homebot.json` as `side` |
| `agent.open.before` | blocking | append the rules note (skip `purpose:"history"` and non-Claude) |
| `agent.create.after` | event | restamp a schedule run `scheduled` or a worker `worker` from its labels |
| `agent.archive.after` | event | a main archived by hand clears `mainAgentId` |

Fail-safe rules (one throwing open hook once broke every create and send on a daemon):

1. Every hook body runs inside `safe()`: errors are logged and the hook returns "no change".
2. Hooks return before any I/O for agents without `metadata.homebot`; `create.before`'s `existsSync(<cwd>/homebot.json)` is the one exception.
3. Blocking hooks do only synchronous, size-bounded reads of regular files (`homebot.json` ≤16 KB, `SOUL.md` ≤20 KB).
4. The plugin never modifies an agent without `metadata.homebot` and never touches a schedule.

Storage: identity and preferences in the home; tidy-up state and history in `<home>/.homebot/tidy.json`; pointers in workspace and agent metadata; locks, the pending-rotation map and running tidy-ups in memory. No settings document, no plugin data directory, no runtime dependencies, no build step.

## 9. Limits

- A daemon stop between creating the new main and archiving the old one leaves two `role:"main"` agents; the pointer names the new one and the panel lists both until the old one is archived by hand.
- Delegation depends on the model following the rules. In acceptance a main on Paseo's default model (Opus 5.5) handed a multi-file task to a worker unprompted and relayed the worker's permission requests to the owner. With Haiku 4.5 as `main.model` the main did such work itself unless asked to hand it to a worker, and tried to approve its worker's permissions (stopped by the prompt); with a small model, owners trigger delegation by asking.
- A worker in another workspace is detached rather than archived on rotation; its notice to the archived parent is probably lost too (from source, not tested), so the guard counts it.
- Retired-main Claude transcripts may be deleted after Claude Code's `cleanupPeriodDays` (30 by default); Paseo's own timeline stays.
- Locks are per plugin process; two daemons on one home are unsupported.
- `/newmain force` sent while a non-force rotation is pending joins that rotation; if it then refuses for workers, send `force` again.
- The worker guard's 10 s window is a heuristic for Paseo's delay in delivering `agent_finished`; a notice delayed longer than that is lost on rotation.
- The worker check after the flush can still refuse, so a main told it is retiring may be kept; its memory flush is harmless.
- A failed create or adopt archives the workspace it made, but Paseo's project record for the folder stays in the sidebar until removed by hand.
- `bot.sync` assigns a missing `bot` label once per workspace per daemon run, so a label taken off a bot workspace by hand comes back after the next daemon (or plugin) restart.
- A replaced `icon.svg` shows in the Bots section after the next icons fetch (the section remounts, or a minute has passed). An icon that fails Paseo's SVG check shows the Lucide `Bot` icon; id scoping covers quoted `id`, `url(#…)` and `href="#…"` only.
- With homebot on several hosts Paseo renders the Bots section once, for the host of the screen on show (else the host last picked in a homebot screen); it lists that host's bots only.
- The tidy-up's checks bound what a draft can do but not whether a merged or replaced fact is right; History and Undo are the remedy. The bot's chats can write `MEMORY.md` at any time; the tidy-up only avoids overwriting them (the live re-read and the changed-line refusal), it does not lock them out, and an edit a chat makes to a tidied line is seen by Undo only when its text changed. Its run reads the 200 most recently updated agents on the host.
- A non-Claude agent created with a preset `metadata.homebot` keeps that stamp and its role (listed under `main` if preset `main`) in the Bot panel.
- The plugin tells Claude from other harnesses by the provider id `claude`. A custom provider that extends `claude` (such as a GLM profile running Claude Code) also has auto memory, so it gets the memory index twice.
- Outside Paseo (`codex` or `pi` run directly in the home) there is no rules note: the soul and skills load, memory does not.

## 10. Memory tidy-up

A port of Orca's nightly Tidy-up (full-draft mode, `stablyai/orca` d23f9e2: `main/bots/bot-memory-tidy-up*.ts`, `shared/bot-memory-lines.ts` and its fences and anchors, the Undo in `bot-memory-record.ts`, the secret patterns of `crash-report-redaction.ts`). Prompt, limits, checks, writes, schedule and failure rules follow Orca; only what Paseo does differently differs (below), plus one addition: a line the chats use again gets today's date and moves to the top, and merged lines keep the newest date (Orca keeps the earliest), so lines in use stay new and unused ones sink and move out first.

Memory format: Orca's. `MEMORY.md` (Claude Code's auto memory index, loaded at every start) holds one line per fact, `- YYYY-MM-DD fact` (an Orca-era ` · from: X` is kept), newest first, details in `memory/<topic>.md` behind a pointer line. That is Claude Code's own index-plus-topics layout with facts as the index lines; Claude Code's link-style lines (`- [Title](file.md) — hook`) are undated, so the tidy-up never takes them out. A new bot's `MEMORY.md` starts as Orca's seed (`# Memory` and the line "One line per fact, newest first. Longer notes go in memory/<topic>.md."), and the rules note carries Orca's memory rule ("one line per fact, details in memory/<topic>.md; date new lines, never store secrets"). Claude Code's own `autoDreamEnabled` is not used: it cannot be relied on and turns `MEMORY.md` into a pure link index.

When: a 5-minute timer (`startTidyTimer`) on the plugin's Paseo handle. A night starts at 3 AM local plus a fixed per-bot offset under an hour (`sha256(botId)`), and is due until the next night unless it already had a run (failed or not), found no new chats (`checkedAt`), or, once a week, one applied in the six nights before. A run the host's sleep cut short (wall clock against a clock that stops in sleep) does not use the night up and is tried again after 15 minutes; a host asleep through the night catches up on its first awake tick. The first night is the one after this host first offered the tidy-up to the bot (`offeredAt`); turning it on catches up no night that began before. At most 2 run at once; a run starts only while no chat of the bot (any role) is running or initializing. Ten failures in a row since it was last turned on turn it off, and the panel says why.

Reads: the bot's main, previous and side chats (Slack chats are side chats) spoken in since the watermark: `through` (the start of the last run that applied), else `firstFrom` (where the first run read from, kept so a failure never moves it), else 24 h back. From each: the owner's messages, and the bot's replies in turns only the owner asked. Paseo has no per-message sender, so the owner is read from the text: a Slack frame gives only its body (no `<context>` thread history, no markup), the retire flush prompt and slash commands are not the owner's, and a turn with a worker notice or another agent's message (`paseo-agent-message:` tool calls) gives nothing of the bot's. At most 20 chats, newest first, each cut to its latest 4,000 characters, 40,000 in all; topic files 3,000 characters each and 12,000 in all; the archive's last 6,000.

Run: a no-tools conversation in the bot's home, as in Orca, so it knows its soul and memory: a background agent on the main's provider and model (`mainConfig`), held to no tools as far as the harness allows — Claude: mode `default`, `extraArgs: {tools: ""}`; Codex: provider options `sandbox_mode: "read-only"`, `approval_policy: "never"`, `web_search: "disabled"` (a write fails instead of waiting for approval); Antigravity: mode `plan`; any other (pi): the prompt's "Use no tools" only. Title "Tidy-up", label `homebot.tidy=<botId>`, metadata `homebotTidy` (so `agent.create.before` does not stamp it a bot chat: no rules, not read as a chat, not counted as busy), archived when it ends; 10 minutes at most. One left behind by a restart is archived on the next tick, and its run recorded as cut off.

Apply (`memory-lines.ts`): parse the `BEGIN/END` blocks; refuse a bad topic name (`archive` reserved), a filed line that is not a word-for-word copy of a `MEMORY.md` line, more than 20 filed, more taken out (moved or replaced, not filed) than `max(ceil(facts/5), facts−60)`, more added than taken out + 6, or a result past 200 lines that is not shorter. Secret-looking new lines are dropped; undated lines are never taken out; a fact the file states more than once is merged into the draft's line; a dated fact the draft gives a newer date (a line in use again) moves to where the draft puts it with that date, and is neither archived nor counted as taken out. Then, synchronously: read the live `MEMORY.md`, refuse if a line the draft takes out has changed or gone (a chat's newer correction wins; the next run tries again), write the topic files (each line once), the archive (`· moved <date>`, or `~~fact~~ · replaced <date>`), then `MEMORY.md`. Only a run that applied moves the watermark; a failure keeps its chats.

History and Undo: each change to `MEMORY.md` by a tidy-up, and each Undo, is a row (added and removed lines; kept 90 days, last 10 shown). Undo is Orca's: the lines the change added that are still there as written and that no later row touched come out; the lines it took out go back, unless one of its lines was edited or taken out since, in which case the old words stay out. Topic and archive files keep their copies.

Not ported, because Orca is the writer of a bot's memory and homebot is not (Claude edits the files itself): History rows and Undo for chat edits, the ` · from:` marks on new chat facts, putting back lines a chat dropped, and the guard that a chat's edit to a tidied line wins over a later row. Also left out: Orca's ops pilot and status migration, usage-limit holds, and the Look around feature they share code with.

## Removed and why

| Removed | Why |
| --- | --- |
| Message channels (router, Feishu and loopback connectors, settings document and screen, thread chats and their deny list, reply routing, the lark SDK and the build step) | The in-app experience comes first; channels return later as a separate plugin. |
| Heartbeats (CLI wiring, reconcile, `PASEO_AGENT_ID` impersonation, reading `$PASEO_HOME/schedules`, `bot.set-heartbeat`, `/heartbeat`, `HEARTBEAT.md`, the badge text, `lastHeartbeatAt`) | Paseo's new-agent schedules do recurring work in their own chat and notify natively. |
| Scoped permission auto-deny and `permissionTimeoutSec` | It existed for unattended heartbeat turns in the main; a schedule run is its own agent. |
| Plugin permission notification | Paseo already sends "Agent needs permission". |
| The emoji (form field, `bot.create` input, default `🤖`) | `icon.svg` identifies a bot; chat titles and the rules head use the name. |
| Pinning bot workspaces and the "bot" / "bot · no main" row badge | The `bot` label, its filter, the icon and the Bots section cover them; a tap in the Bots section recreates a missing main. |
| Codex injection of `SOUL.md` | Other harnesses read the soul from `AGENTS.md` and skills from `.agents/skills/` themselves; the plugin injects only the memory index. |
| The start pass (archive extra mains, reconcile at plugin start) | Its main job was heartbeat reconcile; the rare extra main is a documented limit. |
| The PreCompact template hook | Its note was about channel messages awaiting replies. |

## Channels

Message channels are a separate plugin on top of this one, [homebot-channels](https://github.com/wangfh5/paseo-homebot-channels) (Slack). It talks to homebot only through workspace and agent metadata.

## Testing

Only in an isolated daemon, never in `~/.paseo`; see README.md. Test homes go in `/private/tmp/homebot-it-<name>` (a home cannot live under a Claude scratchpad); delete them and the `~/.claude/projects/*` folders they create afterwards. Use `claude-haiku-4-5` for turns.

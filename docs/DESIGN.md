# Homebot design

Targets Paseo 0.20.0 with Claude Code. Plugin id `homebot`.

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

Agents of every provider become bot chats. Paseo runs them all in the home, so Codex, pi and Antigravity read the soul and skills themselves (`AGENTS.md`, `.agents/skills`), and the rules note brings them the memory index (4). The main chat's provider is `main.provider`; workers and channel chats follow it.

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
{ "homebot": 1, "id": "b_<uuid>", "name": "Atlas", "main": { "provider": "claude", "model": "claude-haiku-4-5-20251001", "modeId": "auto" } }
```

- A folder is a bot home only if `homebot.json` is a regular file of at most 16 KB (opened non-blocking and checked with `fstat`), parses, has `homebot: 1` and an `id` matching `^b_[0-9a-f-]{36}$`.
- Defaults: name `Bot`; `main.provider` `claude`; `main.model` unset (the model Paseo marks as the provider's default); `main.modeId` unset means `auto` for Claude and the provider's default otherwise; `main.thinkingOptionId` unset means the model's default thinking level. New bots are written with `{provider: "claude", modeId: "auto"}`. `mainConfig` checks a set `main.model` against `providers.listModels(provider)` and a mode against `providers.listModes(provider)`; for a provider without modes (pi) a set mode is dropped, so a leftover `auto` does not block it. A set `main.thinkingOptionId` must be one of the chosen model's `thinkingOptions` and is dropped for a model without any; the main, workers (in the delegation note's `settings`), channel chats and the tidy-up all get it. Keys the plugin does not know are kept when it rewrites the file. New bots get no `emoji`; a non-empty one in an older file still prefixes chat titles, the rules head and notifications (`<emoji> <Name>`).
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

For a provider other than `claude` the block ends with `memory/MEMORY.md` itself (its first 200 lines, as Claude Code's auto memory loads, cut at 8 KB; a file over 64 KB gets a line saying to read it), since no other harness loads it; topic files stay on disk.

- main and side: `[Bot <Name>] This chat is the bot's main chat | a side chat of the bot. Home: <home>.`, the memory line, then the delegation section (5), or `Delegation: follow the "## Delegation" section of SOUL.md.` when `SOUL.md` has that heading.
- scheduled: identity, the memory line, "do the work yourself; do not start other agents (this chat is archived when the run ends)", "if you hit a problem and found the fix, note it where the next run will read it: in the skill that guided this run (its notes), else in memory" (the tidy-up does not read scheduled runs, and their lessons live in tool calls it would drop), and "when nothing needs the owner's attention, reply exactly NO_REPLY".
- worker: identity, "do the task in your brief; leave SOUL.md and memory to the chat that started you", and "end with the result first, or blocked because X; long output in a file".

The memory lines: one short dated line per fact in `memory/MEMORY.md` with details in `memory/<topic>.md`, no secrets, memory is notes to consult while standing rules belong in `SOUL.md`, and a changed fact is edited or removed in place rather than added again. Claude chats also hear that this layout replaces Claude Code's own auto-memory file format (no per-memory frontmatter files).

At a run's or worker's first open its stamp still says `side`; the role for the note comes from the open request's labels. `agent.create.after` then reads the labels (`refresh()`) and restamps the agent `scheduled` or `worker`.

## 5. Delegation

Workers are Paseo agents started with the Paseo MCP tool `create_agent` from inside the chat. Since Paseo 0.22 an attached `create_agent` (the default, `detached: false`) subscribes the parent durably (`subscribe` defaults to true), so the worker's last message comes back to the parent as an `agent_finished` (or `agent_errored`) notice that starts a new turn. `paseo run` from Bash sends no notice and blocks without `--no-wait`, so it is not used.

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
| Bots section | `addSidebarHeaderItem` | "Bots" and "+" (the bot form, with a New folder / Existing folder switch), then one `SidebarRow` per bot workspace of every connected host (`useWorkspaces` on `metadata.homebot`, no `hosts` filter: the section is drawn by the selected host, which changes with the workspace or panel opened): `metadata.homebotIcon` (fallback Lucide `Bot`), name (with the host label when bots span several hosts), and a status badge on the icon's corner drawn like Paseo's project badge (its `statusDot*` colours, hard-coded light and dark since plugin themes lack them): Paseo's own `indicator` of the bot project's live, non-background workspaces on the bot's host (main, side and channel chats, workers, schedule runs; it alone sees pending permissions), first of needs input (amber `!`), failed (red dot), working (turning ring); else a green dot when any of those chats has an unread finish, except workers (`parentAgentId`: they report to the chat that started them) and chats whose agent metadata `homebotDelivered` is true (a channel plugin sets it while the chat's last reply reached the owner elsewhere, as homebot-channels does). Mounting calls `bot.sync` on the selected host (TanStack Query, 60 s stale). A tap opens `open-chat` with the bot's `hostId`; plugin RPCs reach only the selected host, so a bot elsewhere with no live main opens its workspace instead of `ensureMain`. |
| Open-chat screen | `addScreen` `open-chat` | Sidebar items cannot navigate to an agent; the row opens this screen, which calls `navigation.openAgent` with the live main, or first `bot.open-main` (`ensureMain`) when there is none. |
| New bot form | `addScreen` `bot-form` | name, icon picker (4 glyphs, 6 gradients, previewed with `Icon`), main chat model and thinking (`HarnessPicker` in `client/harness.tsx`: Paseo exports no model picker to plugins, so it redraws Paseo's from `SettingsRow`, `ProviderIcon` and React Native views: a row with the chosen model opens an inline menu with a search box over every harness's models, harnesses left and models right (with `id` and "default"; `legacy` ones behind "Show N older models"), or below 400 px a drill-down of harnesses then models; picking the model Paseo marks default leaves `main.model` unset. Thinking is a separate `SettingsSelect` of the chosen model's `thinking` levels, as Paseo's composer keeps it apart; another harness resets it, another model keeps it when that model has it), parent folder; also Adopt |
| Bot button | `addHeaderButton` per bot workspace, kept in step by a `workspaces.list` subscription (`client/bot-button.ts`) | the bot's `metadata.homebotIcon` (fallback Lucide `Bot`), no label; opens the Bot panel in the Explorer. The panel (and homebot-channels' Slack and Feishu) requires a `botId` param only to stay out of the "+" menu, which cannot be filtered per workspace (getpaseo/paseo discussion #14817) |
| Bot panel | `addWorkspacePanel`, `locations: ["explorer"]` | main and side chats from `useAgents`; the latest 5 scheduled runs from `paseo.agents.list` with archived agents (the client store holds none); home path; Main chat harness (`bot.main` shows provider, set model and thinking, the resolved `provider/model` and thinking, or the error that blocks it; the modal's `HarnessPicker` saves with `bot.main.set`, which refuses what `mainConfig` rejects and keeps `main.modeId` only within the same provider; the row reads e.g. "Codex · GPT-6.2-Sol · high", then offers New main chat); separate Chat tidy-up and Structure review cards (`bot.tidy.status` polled every 20 s, 3 s while running), local suggestions and shared History with Restore; New on the main row (a confirm modal unless the host setting `preferences.confirmNewMain` is off; then it waits for `mainAgentId` to change and opens the new main with `useWorkspaceLayout(...).open({ panelId: "paseo/agent" })`, as the Command Center item and `/newmain` do by polling the workspace); Slack and Feishu (`useWorkspaceLayout(...).open({ panelId: "homebot-channels/<slack or feishu>", params: { botId } }, { placement: { type: "explorer" } })`, the only reference to the channels plugin; a throw shows "needs the homebot-channels plugin"); Retire (tap twice). One column, sized for the Explorer. |
| Command Center | `addCommandCenterItem` | global "New bot…", "Adopt folder as bot…"; workspace "New main chat" (open a main from the Bots section) |
| Slash command | `addSlashCommand` | `/newmain [force]` |
| Settings | `defineSettings` (host scope) + `addSettingsScreen` | `confirmNewMain` (default on), read only by the app |
| Notifications | server `notifications.send` | "New main chat ready", rotation errors. A `/newmain save` flush turn also raises Paseo's native "Agent finished" notice for the old main (body usually `NO_REPLY`). |

Command Center items cannot be scoped to bot workspaces; elsewhere they answer "Not a bot workspace". Opening an archived run lands on Paseo's "Workspace archived" page (Unarchive to read it), as History does.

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

The bot home holds identity and preferences. `.homebot/tidy.json` stores scheduler state and `.homebot/changes/` holds recent snapshots. Paseo workspace and agent metadata link back to the bot. Locks, pending rotations and active runs live in memory.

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
- Validation can catch file conflicts and structural problems. It cannot verify the meaning of every fact. Check the diff in History before restoring a snapshot, since Restore can overwrite subsequent edits.
- A non-Claude agent created with a preset `metadata.homebot` keeps that stamp and its role (listed under `main` if preset `main`) in the Bot panel.
- The plugin tells Claude from other harnesses by the provider id `claude`. A custom provider that extends `claude` (such as a GLM profile running Claude Code) also has auto memory, so it gets the memory index twice.
- Outside Paseo (`codex` or `pi` run directly in the home) there is no rules note: the soul and skills load, memory does not.

## 10. Memory tidy-up

AutoDream-style nightly memory consolidation in an isolated staging workspace, with post-run safety rails and full-directory snapshot Undo (`server/dream.ts`, `server/tidy.ts`, `server/tidy-schedule.ts`).

Memory format: index-plus-topics layout shared by Orca and Claude Code. `MEMORY.md` (loaded at every start, capped at 200 lines / 8 KB) holds short dated facts (`- YYYY-MM-DD fact`, about 150 characters at most, newest / most used near the top, optional ` · from: X` provenance; the date says when the fact became true and is not refreshed on use; state-like facts such as versions or deploy status carry `(as of YYYY-MM-DD)` and are rewritten in place) plus pointers to structured topic wikis in `memory/<topic>.md`. Undated link lines (`- [Title](file.md) — hook`) are kept unless obsolete. `memory/archive.md` records retired/replaced facts, and `memory/tidy-log.md` records a human-readable audit trail (explicitly excluded from recursive memory ingestion).

When: a 5-minute timer (`startTidyTimer`) on the plugin's Paseo handle. A night starts at 3 AM local plus a fixed per-bot offset under an hour (`sha256(botId)`), and is due until the next night unless it already had a run (failed or not), found no new chats (`checkedAt`), or, once a week, one applied in the six nights before. A run the host's sleep cut short (wall clock against a clock that stops in sleep) does not use the night up and is tried again after 15 minutes; one whose turn the harness ended with an error (a usage limit, an outage) is tried again after an hour, up to 5 times, and only the last of these counts as a failure; a host asleep through the night catches up on its first awake tick. The first night is the one after this host first offered the tidy-up to the bot (`offeredAt`); turning it on catches up no night that began before. At most 2 run at once; a run starts only while no chat of the bot (any role) is running or initializing. Ten failures in a row since it was last turned on turn it off, and the panel says why.

Reads & Staging (`dream.ts`): reads the bot's main, previous and side chats (channel chats are side chats) spoken in since the watermark (`through`, else `firstFrom`, else 24 h back). Only the owner's messages and the bot's replies in turns only the owner asked are exported (channel frames stripped to body, slash commands and retire flush skipped, worker/agent-message turns excluded). Up to 20 chats (24,000 chars each, 160,000 chars total) are written as read-only Markdown files under `<staging>/chats/` with `chats/INDEX.md`, alongside a full copy of `<home>/memory/` under `<staging>/memory/`, in a stable per-bot temp folder (`os.tmpdir()/homebot-dream-<uid>/<botId>/<name of the home folder>`; the whole `<botId>` level is removed before and after each run). The last level is there for memory tools that name a project after the cwd's last segment: it groups these runs with the bot. The bot's `SOUL.md` (capped at 4,000 chars) is included in the prompt as read-only identity context.

Run: a background agent on the main chat's provider, model and thinking option (`mainConfig`), launched with `cwd: <staging>` (mode `0700`) so files outside `memory/` are physically absent from its workspace. Its background workspace is created first, explicitly in the project of the bot's workspace: left to itself, Paseo registers the staging folder as a project, and a project stays until someone deletes it (the plugin SDK cannot). If the bot's workspace has no project, that is what still happens, rather than no tidy-up. A pre-run safety snapshot is saved before the agent starts. Tool access per harness: Claude Code `modeId: "acceptEdits"` with `extraArgs: { tools: "Read,Edit,Write,Glob,Grep", disallowedTools: "mcp__*" }` (built-in file tools only, no Bash/Web/MCP); Codex `sandbox_mode: "workspace-write"`, `approval_policy: "never"`, `web_search: "disabled"`; Antigravity `modeId: "accept-edits"`; other harnesses base config in staging `cwd`. The prompt runs a four-phase AutoDream loop (Orient → Gather signal from `./chats/` → Consolidate & rewrite topic wikis in `./memory/` → Prune & index `MEMORY.md` + prepend `memory/tidy-log.md`). Title "Tidy-up", label `homebot.tidy=<botId>`, metadata `homebotTidy`, archived when done along with its background workspace (the workspace also when the agent could not be created); 10 minutes at most. The prompt states `MEMORY.md`'s size, since the agent cannot count bytes; past 7 KB (`INDEX_BYTE_SOFT_CAP`) or 200 lines it asks to demote the longest lines to about 6.5 KB (`INDEX_BYTE_TARGET`). If the result would be refused only for `MEMORY.md`'s size (`oversizePrompt`), the same agent gets one more turn with the measured size before it is archived, within the same 10 minutes; validation then runs as usual.

Validate & Commit (`dream.ts`): after the agent finishes, before touching live `<home>/memory/`, the plugin checks: (1) top-level files in `<home>` outside `memory/` and `homebot.json` match their pre-run SHA-256 hashes, (2) live `<home>/memory/` did not change concurrently while tidying (transient; retries without incrementing the failure streak), (3) staging contains no symlinks, unsafe paths, or oversized files, and no write collides with a live symlink or oversized (>256 KB) file, (4) newly added secret-looking lines across all files are stripped (`looksSecret`), (5) `MEMORY.md` is non-empty, stays within 200 lines and 8 KB (`INDEX_BYTE_CAP`), or strictly shrinks on whichever of the two it already exceeded (64 KB is a hard limit), (6) `archive.md` and `tidy-log.md` were not deleted or truncated by >50%, and (7) no catastrophic directory wipe occurred. Log-only edits (`tidy-log.md` alone) and untouched seeded `MEMORY.md` count as no-op (dropping the unused pre-run snapshot). If substantive files changed, a fallback entry is prepended to `memory/tidy-log.md` if the agent didn't write one, and staged files are synced atomically into `<home>/memory/` (deletes run before writes so case-only renames work on APFS; `<!-- DELETE -->` on non-`MEMORY.md` files deletes them). Staging is always cleaned up in `finally`.

History and Snapshot Restore: `.homebot/tidy.json` (v2) stores only compact scheduler state (`through`, `firstFrom`, `checkedAt`, `offeredAt`, `turnedOff`, last 30 `runs`, `lastChangeId`). Each substantive consolidation (and each Restore) is stored as a self-contained directory `.homebot/changes/<id>/` with `change.json` (header, `files`, lineage `counts`, `afterHash`, `note`), `before/` (full `memory/` snapshot excluding `tidy-log.md`), and `after/` (only files written by that change, excluding `tidy-log.md`). Up to 15 committed change directories (ordered by `change.json.at`, not filesystem `mtime`) plus up to 3 uncommitted pre-run failure backups are retained. `bot.tidy.status` polls `tidy.json` + change headers and a structure scan of `memory/` for the review's signals (no hashing or diff lines); `bot.tidy.history` is fetched on demand when opening History or expanding the lineage-grouped `MEMORY.md diff` disclosure, computing diffs from `before/MEMORY.md` vs `after/MEMORY.md`. Restoring checks `busy()` and protected paths, requires inline confirmation in the UI (warning when `overwritesNewer` via `hashMemoryTree` excluding `tidy-log.md`), preserves and appends a `Restored` entry to `memory/tidy-log.md`, and saves the pre-restore state as a new reversible change directory. Legacy v1 `tidy.json` + `.homebot/snapshots/` are lazily and idempotently migrated on first read (old Orca rows without snapshots become view-only history).

### Weekly structure review

The nightly run absorbs new chats and is told to file each fact where a future chat would look for it, and not to stuff a new domain into a file the structure scan marks as broad; it never splits or renames files. A separate weekly run reorganizes `memory/` itself (`server/structure.ts`, `restructurePrompt` in `dream.ts`), because absorbing new facts and re-cutting the topic taxonomy pull an agent in opposite directions.

- Signals (`scanStructure`, deterministic, hints only): `catch-all` (generic file name such as notes/misc/workflows with 2+ `##` sections), `large` (6+ sections or 12 KB: check one domain), `tiny` (< 500 B, ≤ 2 bullets), `orphan` (not referenced from `MEMORY.md`), `dangling` (`MEMORY.md` points to a missing file), `duplicate` (identical bullet in two topic files). `MEMORY.md`, `archive.md`, `tidy-log.md`, `journal/` logs and `imported-*.md` reference imports are never topics, and the prompt names the last three as hands-off. Code only counts; the agent decides whether sections really share a domain, and logs why it left a flagged file alone.
- When: Sundays from 5 AM plus the bot's fixed offset (`weekSlotOf`, `restructureDue`), any time that week if the host slept (first awake tick), never in the week it was first offered on this host (`structure.offeredAt`) or turned on (`homebot.json` `restructure: { on, since }`, on unless set off). A tick that has the night's tidy-up due starts that first; one bot never has two runs at once. Failures are not counted toward a switch-off; the next week tries again, after the same hourly retries when the harness cut the turn short. Review runs are kept apart from nightly ones in `tidy.json` (last 10 vs last 30). Bot panel: "Structure review" disclosure with current signals, last review, switch, and Review now (`bot.tidy.restructure`).
- Run: the same staging, harness config and safety rails as the nightly run, with no `chats/`. The prompt hands over the structure report, asks for the 3 most valuable structural changes (split, merge, rename, move, dedupe, fix pointers), forbids adding, rewording or dropping facts (obsolete ones go to `archive.md`), allows only pointer edits in `MEMORY.md` plus demoting an overlong line to a one-sentence summary + pointer once its full line is in the topic file (required while `MEMORY.md` is over 8 KB), bans generic file names, and asks for a `## <date> · structure review` log entry with a `Pending:` list that also names state-like facts whose `as of` is over 14 days old and rule-like entries to promote to `SOUL.md` (never edited by the review).
- Fact tracing (`traceFacts`): each content line of `MEMORY.md` and topic files before must be found after (verbatim ignoring pointers, or token similarity ≥ 0.5): a topic line in a topic file or `archive.md` (never just in a `MEMORY.md` summary), a `MEMORY.md` line anywhere. Each new bullet after (outside `archive.md`) must have a near source before. Bold label-only bullets count as headings. `MEMORY.md` lines that are little more than a pointer (≤ 5 content words) to a file the review created or removed, or one already missing, are pointer edits and not traced, except that a new dated short line must take at least half its words from its target. A `MEMORY.md` fact found only in a topic file afterwards is kept but warned as `demoted` (it is no longer loaded at every start), unless a `MEMORY.md` line pointing at that file takes at least half its words from it: that summary is neither unsourced nor the demotion warned. More than 10 untraced facts, or 3+ that are over 15 % of all, or more than 10 unsourced bullets refuses the run (live `memory/` untouched, pre-run backup kept); fewer are kept as `warnings` (with dangling pointers after the run) on the change and shown in the panel next to Restore. Traced `moves` (`from → to · N lines`) are stored on the change and shown instead of a line diff. Known limits: facts invented as prose or table rows, an undated short claim pointing at a new file, and mass archiving (visible only as moves to `archive.md`) are not flagged; a daemon reload during a review uses up that week. The change is `by: "restructure"` in `.homebot/changes/` and restorable like any other.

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

Message channels are a separate plugin on top of this one, [homebot-channels](https://github.com/wangfh5/paseo-homebot-channels) (Slack, Feishu). It talks to homebot only through workspace and agent metadata.

## Testing

Only in an isolated daemon, never in `~/.paseo`; see README.md. Test homes go in `/private/tmp/homebot-it-<name>` (a home cannot live under a Claude scratchpad); delete them and the `~/.claude/projects/*` folders they create afterwards. Use `claude-haiku-4-5-20251001` for turns.

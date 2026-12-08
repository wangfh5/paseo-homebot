# Homebot

Homebot 给 Paseo 带来一种"看得见内部"的个人 bot。**一个 bot 就是一个文件夹，Paseo 把它当作普通工作区打开**：右侧文件树里就是它的灵魂（`SOUL.md`）、技能（`.agents/skills/`）和记忆（`memory/`），和它的对话并排，没有任何藏起来的状态。**一个 bot 就是一个 Paseo agent**：对话、定时任务、worker 和通知都是 Paseo 原生的，Homebot 只在提示词上引导 bot 去编排它们。**记忆是"一个索引 + 若干主题文件"**，和 Orca 的 bot 及 Claude Code 自动记忆是同一种结构，并像 Orca 一样每晚整理，所以 Orca 的 bot 几条命令就能搬过来，Hermes 的 bot 也可以让新 bot 自己完成迁移。**消息渠道是可选的**（Slack 在单独的 `homebot-channels` 插件里），**界面完全按 Paseo 原生风格绘制**，用起来就像 Paseo 自带的功能。

具体来说，一个 bot 是一个 home 文件夹加上一个以 bot 名字命名、带 `bot` 标签的 Paseo 工作区；文件夹里的 `icon.svg` 就是它的图标。工作区里有一个当前主对话，以及你在里面开的任意次对话。主对话可以跑在 Claude Code、Codex、pi 或 Antigravity 上；其他 Paseo provider 也能选，但没有测试过。

## 工作方式

harness 直接从 home 文件夹读取 bot 的灵魂和技能：`AGENTS.md` 链接到 `SOUL.md`，技能放在 `.agents/skills/`，Codex、pi 和 Antigravity 会自己加载；对 Claude Code，`CLAUDE.md` 引入 `SOUL.md`，`.claude/skills` 链接到同一份技能。记忆是 `memory/MEMORY.md`：Claude Code 把它当作自动记忆加载，其他 harness 上的对话由 homebot 把它放进规则提示里。对话、历史、通知、worker 和定时任务由 Paseo 提供。Homebot 只补两者都没有的部分：

- 给 bot home 里的每个对话（不论哪个 provider）打上所属 bot 的标记：主对话、次对话、worker 或定时任务运行，包括用原生的新建对话按钮、CLI、定时任务或其他对话开出来的。
- 每次打开 bot 对话时，追加一段简短的规则提示：bot 的名字和 home、记忆怎么用、什么时候把大活交给 Paseo worker（按 notes 最合适的 Paseo agent profile 启动，在 Settings › Host › Agent profiles 里设置；没有合适的就用主对话自己的 harness；通过 Paseo 的 `create_agent` 工具启动，worker 完成后结果会送回对话）。`SOUL.md` 里的 `## Delegation` 小节可以替换默认的委派规则。
- 按需换掉主对话。旧主对话先被要求把值得长期保留的内容存进记忆，然后归档，历史仍可查看。如果主对话还有在跑的 worker（包括在等后台命令的，或者 10 秒内刚完成、结果还在路上的），它会拒绝并列出这些 worker，因为归档主对话会把它们一起归档。
- 每晚整理一次每个 bot 的记忆（tidy-up），做法和 Orca 的 bot 一样。凌晨 3 点起，当 bot 空闲且有新对话时，在 bot 的 home 里用主对话的 harness 跑一次，尽量禁止使用工具（Claude Code 关掉工具，Codex 用只读沙箱，Antigravity 用 plan 模式；pi 只靠提示词）。它读取上次整理以来主人的消息（主对话、次对话和 Slack 对话里的；不含 worker、定时任务、其他 agent 和 Slack 话题上下文）以及 bot 对这些消息的回复，加上 `memory/`，然后给出草稿：新的 `MEMORY.md`、要归档到 `memory/<topic>.md` 的行，以及被新事实取代的行。Homebot 按 Orca 的规则检查草稿（除去被拿掉的，最多新增 6 条事实；最多拿掉五分之一的行；只接受带日期的行；归档的行必须逐字照抄；不能有像密钥的行；索引最多 200 行），再写到当时的文件上；如果某个对话改过草稿要拿掉的行，就什么都不写，稍后重试。拿掉的行进 `memory/archive.md`。主机夜里睡眠的话，醒来后补跑；失败的一次会把对话留到下一晚；连续失败十次会自动关闭。记忆沿用 Orca 的格式，也就是 Claude Code 的"索引加主题文件"结构，每条索引行一个带日期的事实：`MEMORY.md` 里是 `- 2026-12-07 事实` 这样的行，细节放在主题文件里。

## 使用

- 侧边栏：顶部的 Bots 分区列出所有已连接主机上的 bot，不论当前选的是哪台（bot 分布在多台主机时，名字后面会带上主机名），带有它们的图标和一个跟 Paseo 自己一样的状态角标：bot 的任何对话、worker 或定时任务在工作时转圈，有对话在等权限时显示提醒，出错后显示红点，有未读回复时显示绿点（worker 的回复，以及已由渠道插件送达的回复，比如 Slack，不算）。点一个 bot 打开它的主对话（没有就新建一个；另一台主机上没有活跃主对话的 bot 会打开它的工作区）；"+" 打开 bot 表单（新文件夹或已有文件夹）。用 Paseo 的标签筛选 `bot` 可以把 bot 工作区从工作区列表里隐藏。
- 新建 bot（"+" 或 Command Center）需要填名字、选图标（机器人、猫、猫头鹰或幽灵，配六种渐变色之一；不选颜色就按 bot id 挑一个）、主对话的模型（一个仿 Paseo 的选择器：搜索框，左边 harness，右边它们的模型，旧模型折叠；列出本机已就绪的所有 provider；默认是 Claude 的默认模型）和思考强度，以及上级文件夹，然后在 `~/Bots/<name>` 下创建 home 和对应的工作区。之后可以替换 `icon.svg`，或者让 bot 自己画一个。表单的"Existing folder"页（或 Command Center 的"Adopt folder as bot…"）可以把已有文件夹变成 bot，或者让从另一台主机拷过来的 bot home 重新活过来。"New bot…"不接受已有文件的文件夹；那种情况请用认领。
- 在 bot 工作区里：Command Center 的"New main chat"，或在任意 bot 对话里输入 `/newmain`。旧主对话直接归档，不额外跑一轮（夜间整理仍会读它）；`/newmain save` 会先让它把值得长期保留的内容存进记忆；`/newmain force` 即使有 worker 在跑也照换。Paseo 0.19.1 不能按工作区隐藏 Command Center 项，所以它在别处也会出现，并回答"Not a bot workspace"。
- Bot 面板（bot 工作区右侧 Explorer 的"+"菜单里）列出主对话和次对话、最近的定时任务运行，显示 home、主对话的 harness（"Main chat harness…"用同一个选择器换模型或思考强度，先在本机检查再保存到 `homebot.json`；下一个主对话开始生效，面板随后会提示你开一个新的），以及记忆整理（上次运行、上次改动学到了什么、取代了什么、归档了什么、移动了什么、合并了什么、因仍在使用而上移了什么，"Tidy now"，开关以及每晚或每周一次，还有带撤销的改动历史；撤销不会动之后被编辑过的行）。面板上还有主对话的"New"（默认会先确认，可在 Settings › Plugins › Homebot 里关掉；新主对话就绪后自动打开，和 `/newmain` 及 Command Center 项一样）、"Slack…"（在旁边打开 `homebot-channels` 的 Slack 页；主机上没有该插件时会提示）和"Retire bot"。
- 定期任务：用 bot home 作为工作目录创建一个 Paseo 定时任务，用上面任意一种 harness 都行。每次运行都是一个知道 bot 灵魂和记忆的新对话，结束后归档；没什么要报告的运行回复 `NO_REPLY`。

## 设置与限制

- 需要 Paseo 0.19.1 或更高版本，以及 bot 主对话所用的 provider（默认 Claude）。Homebot 唯一的设置（新建主对话前是否确认）保存在本机的插件设置里；除了 home 文件夹和 Paseo 自己的元数据，它不在别处存任何东西。Homebot 本身除了连接本机 Paseo daemon 不发起任何网络请求。它启动或影响的对话跑在你选的 harness 上，所以这些对话读到的内容会发给该 harness 的模型提供方：灵魂、技能和记忆索引（在 Claude Code 以外的 harness 上随规则提示发送），以及夜间整理时主人最近的消息、bot 的回复和 `memory/` 里的文件。整理的状态和历史保存在 `<home>/.homebot/tidy.json`；`homebot.json` 里的 `"tidyUp": {"on": false}`（面板上的开关）可以关闭它。本机第一次见到一个 bot 的那晚之后，才会第一次整理它。
- 一个 bot home 只放在一台主机上。它不能放在 Claude Code 的 scratchpad 文件夹下，那里 Claude Code 会忽略 `CLAUDE.md`。
- 新主对话使用 home 里 `homebot.json` 的 `main.provider`（默认 `claude`；`codex`、`pi`、`antigravity` 也可以）、`main.model`（默认是 Paseo 标为该 provider 默认的模型）、`main.modeId`（Claude 默认 `auto`，其他用 provider 的默认值；没有模式的 provider 会忽略它）和 `main.thinkingOptionId`（思考强度；默认是模型自己的；没有档位的模型会忽略它）。这些 id 必须是 Paseo 列出来的；否则 `/newmain` 会失败并保留当前主对话。worker 和 Slack 对话沿用主对话的 provider、模型、模式和思考强度；夜间整理沿用它的 provider、模型和思考强度。
- 模板在任何修改 `SOUL.md` 前都会询问，并放行 Paseo 的 `create_agent` 和 `list_profiles` 工具；但 Claude Code 只有在文件夹被信任后（用 Claude Code 打开一次）才认这些放行规则，在那之前每个新 worker 都要你批准。不要让 bot 自己批准它的 worker 的权限请求；Paseo 会把这些请求转给 bot 对话。
- Paseo 会为每次定时任务运行显示自己的"Agent finished"通知，即使是安静的 `NO_REPLY`，所以定时频率宜疏不宜密。
- 退役 bot 会归档它的工作区和对话；文件夹和 bot 的定时任务都不受影响。

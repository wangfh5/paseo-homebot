# Homebot

**一个 bot，就是一个带记忆的 Paseo 工作区。** Homebot 的设计原则很简单，Paseo 已经能做的事，就直接用 Paseo。对话、历史、权限、通知、定时任务和 worker 都沿用原生功能。你选的 harness 负责读取指令和技能，Homebot 把这些对话归到同一个 bot 名下，额外维护一份跨对话、跨模型共享的 Markdown 记忆。

具体来说，一个 bot 是一个 home 文件夹加上一个以 bot 名字命名、带 `bot` 标签的 Paseo 工作区；文件夹里的 `icon.svg` 就是它的图标。工作区里有一个当前主对话，以及你在里面开的任意次对话。主对话可以跑在 Claude Code、Codex、pi 或 Antigravity 上；其他 Paseo provider 也能选，但没有测试过。Bots 侧边栏里每个 bot 的图标带着 Paseo 的状态角标，汇总这个 bot 运行的一切，优先级与 Paseo 相同：等待输入、出错、运行中（转动的圆环）、等待子 agent 或后台任务（虚线圆环）、未读回复。

## 工作方式

harness 直接从 home 文件夹读取 bot 的灵魂和技能：`AGENTS.md` 链接到 `SOUL.md`，技能放在 `.agents/skills/`，Codex、pi 和 Antigravity 会自己加载；对 Claude Code，`CLAUDE.md` 引入 `SOUL.md`，`.claude/skills` 链接到同一份技能。记忆是 `memory/MEMORY.md`：Claude Code 把它当作自动记忆加载，其他 harness 上的对话由 homebot 把它放进规则提示里。对话、历史、通知、worker 和定时任务由 Paseo 提供。Homebot 只补两者都没有的部分：

- 给 bot home 里的每个对话（不论哪个 provider）打上所属 bot 的标记：主对话、次对话、worker 或定时任务运行，包括用原生的新建对话按钮、CLI、定时任务或其他对话开出来的。
- 每次打开 bot 对话时，追加一段简短的规则提示：bot 的名字和 home、记忆怎么用、什么时候把大活交给 Paseo worker（按 notes 最合适的 Paseo agent profile 启动，在 Settings › Host › Agent profiles 里设置；没有合适的就用主对话自己的 harness；通过 Paseo 的 `create_agent` 工具启动，worker 完成后结果会送回对话）。`SOUL.md` 里的 `## Delegation` 小节可以替换默认的委派规则。
- 用 `/newmain` 更换主对话，原对话仍可在 Paseo History 中查看。有 worker 在运行时，Homebot 会列出它们并暂停切换。

## 记忆如何延续

例如，你在次对话里说“以后周报先列待办”。整理后，这条偏好可以写入 `memory/MEMORY.md`。下次即使换了模型，新主对话也能读到它。索引每行一条带日期的事实，细节放在 `memory/<topic>.md`。Orca bot 和 Claude Code 自动记忆也采用这种布局。

在 **Bot → Memory** 中可以独立控制两项任务，时间以运行 bot 的主机为准。

- **Chat tidy-up（日常整理）** 默认每晚 3 点起，等 bot 空闲且有新对话时，提取值得保留的信息。范围包括主对话、次对话和渠道对话中的用户消息与 bot 回复，不含 worker 和定时任务。可改为每周一次，或点击 **Tidy now**。展开 **Last run** 查看摘要、文件变化和索引差异。
- **Structure review（结构审查）** 每周日 5 点起检查已有记忆，每次最多做三处调整，例如拆分混杂的主题、合并零散文件、修复索引链接。可点击 **Review now** 手动执行。**Suggestions** 由插件在本地扫描文件生成，无需调用模型。首次审查前也能看到建议。
- **History（变更历史）** 汇总两类任务的变更，保留最近 15 条记录。**Restore** 会将记忆文件恢复到所选变更前的快照，可能覆盖后续编辑。恢复操作本身也会留存快照。`memory/tidy-log.md` 持续记录变更和恢复，不随快照回退。

任务因用量限制或服务故障中断时，Homebot 每小时重试一次，最多五次。两项任务都在临时目录中处理记忆副本。Homebot 检查文件路径、大小和并发修改，结构审查还会追踪事实的去向。少量无法追踪的条目会在历史中提示，超过阈值则拒绝写入。

## 使用

- 侧边栏的 **Bots** 汇集所有已连接主机上的 bot。点击 bot 会回到上次使用的标签页。点击 **+** 可新建文件夹或接管已有文件夹。
- 新建 bot（"+" 或 Command Center）需要填名字、选图标（机器人、猫、猫头鹰或幽灵，配六种渐变色之一；不选颜色就按 bot id 挑一个）、主对话的模型（一个仿 Paseo 的选择器：搜索框，左边 harness，右边它们的模型，旧模型折叠；列出本机已就绪的所有 provider；默认是 Claude 的默认模型）和思考强度，以及上级文件夹，然后在 `~/Bots/<name>` 下创建 home 和对应的工作区。之后可以替换 `icon.svg`，或者让 bot 自己画一个。表单的"Existing folder"页（或 Command Center 的"Adopt folder as bot…"）可以把已有文件夹变成 bot，或者让从另一台主机拷过来的 bot home 重新活过来。"New bot…"不接受已有文件的文件夹；那种情况请用认领。
- 在 bot 工作区里：Command Center 的"New main chat"，或在任意 bot 对话里输入 `/newmain`。旧主对话直接归档，不额外跑一轮（夜间整理仍会读它）；`/newmain save` 会先让它把值得长期保留的内容存进记忆；`/newmain force` 即使有 worker 在跑也照换。Paseo 不能按工作区隐藏 Command Center 项，所以它在别处也会出现，并回答"Not a bot workspace"。
- 点 bot 工作区顶栏里的 bot 头像（手机上是 `···` 菜单里的 **Open Bot panel**），会在右侧 Explorer 打开 Bot 面板。面板列出对话、定时任务（附最近运行）和记忆管理入口。**Main chat harness** 设置 provider、模型、思考强度和模式（Claude 默认 Auto）；最上面的 **Profile** 行列出本机的 Paseo agent profile，选一个就把它的 provider、模型、思考强度和模式复制进表单（不含它的选项和系统提示词；之后改 profile 不会跟着变）；字段与某个 profile 完全一致时显示该 profile 的名字，否则显示 None。设置从下一个主对话生效，对跟随它的定时任务则立即生效；定时任务只跟随模式以外的部分，始终以 provider 的无人值守模式运行。安装可选的 [Homebot Channels](https://github.com/wangfh5/paseo-homebot-channels) 后，可以打开 Slack 和飞书设置。渠道对话默认闲置 3 天后归档，可在 **Auto-archive channel chats** 调整或关闭。手动创建的次对话不受影响。
- 归档一个 bot 对话时，如果它在其他工作区里还留有活跃的子 agent（同一工作区的由 Paseo 自己一并归档），会弹出 **Clean up leftover subagents?** 提示：**Keep** 保持不动；**Restore & ask bot** 恢复该对话，并让它清理这些子 agent 及为它们建的临时工作区。
- 定期任务：用 bot home 作为工作目录创建一个 Paseo 定时任务，用上面任意一种 harness 都行。每次运行都是一个知道 bot 灵魂和记忆的新对话，结束后归档；没什么要报告的运行回复 `NO_REPLY`。
- Bot 面板的 **Schedules** 一节每个定时任务一行：provider 图标、名称、"Daily 08:00 · next in 21h"、最近五次运行的小圆点，最新的在右（绿色完成、红色失败、灰色运行中；悬停或长按显示日期和结果），以及暂停/恢复（‖ / ▷）和立即运行（↻，需再确认一次）。标题右侧的 **History (n)** 按时间倒序列出全部运行，每次 20 条，可按定时任务筛选；点一条打开那次运行的对话，Paseo 会以已归档状态显示，点 **Unarchive** 即可查看。运行按定时任务 id 归属，改名后历史仍在。已结束的一次性任务不再出现在列表里，只在 History 中。点一行打开它的 harness 设置。每个定时任务要么 **跟随主对话（Follow main chat）**，要么 **自定义（Custom）**。跟随时，Homebot 把主对话的 provider、模型和思考强度写进 Paseo 定时任务，模式用该 provider 的无人值守模式（Claude 的 Bypass，Codex 和 Antigravity 的 Full access；provider 没有标记无人值守模式时用主对话的模式），所以 Paseo 自己的定时任务页面显示的就是实际会运行的配置。自定义则保留自己的 harness。定时任务详情里有一个 **Follow main chat** 开关：打开时，模型、思考强度和模式选择器变灰，显示跟随目标；关闭后可以编辑（包括 Profile 行），初始值就是刚才显示的内容。点 **Save** 才会写入，开关和选择器的改动一起保存；关掉详情会丢弃未保存的改动。跟随中的定时任务若在别处被改过，会转为自定义，不会被覆盖。第一次见到的定时任务只有已经一致时才跟随，所以安装或更新插件不会改动任何定时任务。

## 设置与限制

- 需要 Paseo 0.20.0 或更高版本，并在主机上配置所选 provider。对话及记忆整理使用你选择的模型服务，处理的内容可能包括指令、技能、记忆文件和近期对话。`.homebot/tidy.json` 保存调度状态，`.homebot/changes/` 保存变更和快照，`.homebot/schedules.json` 记录每个定时任务 Homebot 上次看到或写入的 harness；`homebot.json` 的 `customSchedules` 列出保留自己 harness 的定时任务。
- 一个 bot home 只放在一台主机上。它不能放在 Claude Code 的 scratchpad 文件夹下，那里 Claude Code 会忽略 `CLAUDE.md`。
- 新主对话使用 home 里 `homebot.json` 的 `main.provider`（默认 `claude`；`codex`、`pi`、`antigravity` 也可以）、`main.model`（默认是 Paseo 标为该 provider 默认的模型）、`main.modeId`（Claude 默认 `auto`，其他用 provider 的默认值；没有模式的 provider 会忽略它）和 `main.thinkingOptionId`（思考强度；默认是模型自己的；没有档位的模型会忽略它）。这些 id 必须是 Paseo 列出来的；否则 `/newmain` 会失败并保留当前主对话。渠道对话沿用主对话的 provider、模型、模式和思考强度，worker 在没有合适的 Paseo agent profile 时也退回到它们；夜间整理沿用它的 provider、模型和思考强度。
- 模板在任何修改 `SOUL.md` 前都会询问，并放行 Paseo 的 `create_agent` 和 `list_profiles` 工具；但 Claude Code 只有在文件夹被信任后（用 Claude Code 打开一次）才认这些放行规则，在那之前每个新 worker 都要你批准。不要让 bot 自己批准它的 worker 的权限请求；Paseo 会把这些请求转给 bot 对话。
- Paseo 会为每次定时任务运行显示自己的"Agent finished"通知，即使是安静的 `NO_REPLY`，所以定时频率宜疏不宜密。
- 退役 bot 会归档它的工作区和对话；文件夹和 bot 的定时任务都不受影响。
- 插件 SDK 没有定时任务接口，所以 Homebot 会单独连接自己所在的 daemon 来读写定时任务。保存主对话 harness 时、插件启动时、每 10 分钟以及面板加载列表时，它会同步跟随中的定时任务。提示词、频率和删除仍在 Paseo 的定时任务页面里操作，插件无法打开那个页面，面板会显示每个定时任务的 id。

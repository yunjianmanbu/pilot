/**
 * English UI copy, keyed by the Chinese source text.
 *
 * Keys are the exact strings passed to `t()`. Dynamic copy uses `{name}`
 * placeholders that match the variables passed to `t()`.
 */
export const en: Record<string, string> = {
  "清晰": "Sharp",
  "均衡": "Balanced",
  "流畅": "Fast",
  "画面档位": "Quality",
  "{width}×{height} · {fps} fps": "{width}×{height} · {fps} fps",
  " · 含思考": " · includes thinking",
  " · 有项目记忆": " · has project memory",
  " 先在设置中配置 API Key。": " Set an API key in Settings first.",
  " 继续完成几个任务即可。": " Complete a few more tasks to continue.",
  "0 = 稳定，2 = 发散": "0 = stable, 2 = creative",
  "1 分钟": "1 minute",
  "10 分钟": "10 minutes",
  "3 分钟": "3 minutes",
  "30 分钟": "30 minutes",
  "5 分钟": "5 minutes",
  "Enter 发送 · Shift+Enter 换行 · Ctrl+Enter 插入当前任务 · @ 调技能":
    "Enter to send · Shift+Enter for a new line · Ctrl+Enter to insert into the current task · @ for skills",
  "Enter 发送 · Shift+Enter 换行 · Ctrl+Enter 插入":
    "Enter to send · Shift+Enter for a new line · Ctrl+Enter to insert",
  "Linux 版": "Linux",
  "MCP 服务器": "MCP servers",
  "OS 沙箱": "OS sandbox",
  "Pilot 不会上传会话或 API Key；连接器只负责转发端到端加密后的密文。":
    "Pilot never uploads sessions or API keys; the connector only forwards end-to-end encrypted ciphertext.",
  "Pilot 不在前台时，运行失败或等待审批会发一条系统通知。任务完成不弹通知，改在侧栏会话行挂「已完成待查看」并在顶部提示，点开即清除。":
    "When Pilot is in the background, run failures and pending approvals send a system notification. Finished runs do not pop up: the session row in the sidebar carries a “done, not seen” badge and a line at the top says how many are waiting.",
  "Pilot 从真实运行中反思，提出行为改进；每个版本都要经过独立模型评审，通过后才会生效，并且随时可回滚。":
    "Pilot reflects on real runs and proposes behavior improvements. Every version is reviewed by an independent model before it can take effect, and you can roll back at any time.",
  "Pilot 会在你的本地工作区中阅读、修改和运行代码。每个工作区拥有独立记忆，并能在真实运行中持续优化自己的行为。":
    "Pilot reads, edits and runs code in your local workspace. Each workspace keeps its own memory and keeps improving its behavior from real runs.",
  "Pilot 写入工作区文件后，这里会显示相对会话起点的差异。":
    "Files Pilot writes in the workspace are shown here as a diff against the session start.",
  "Pilot 只在被授权的工作区内读写文件、执行命令。":
    "Pilot only reads, writes and runs commands inside the workspace you authorize.",
  "Pilot 回复": "Pilot",
  "Pilot 成功写入或修改的文件会自动收集到这里。":
    "Files Pilot successfully writes or modifies are collected here automatically.",
  "Pilot 手机 App": "Pilot mobile app",
  "Pilot 手机 App 下载二维码": "Pilot mobile app download QR code",
  "Pilot 设备互联": "Pilot device link",
  "Pilot 设备互联配对二维码": "Pilot device link pairing QR code",
  "Pilot 提出": "Pilot proposal",
  "Pilot 无法启动": "Pilot could not start",
  "Pilot 是一个本地运行的自主智能体。授权一个文件夹，它就能理解代码、执行命令、修改文件，并把每次经验留在这个工作区。":
    "Pilot is a local autonomous agent. Authorize a folder and it can understand the code, run commands, edit files and keep what it learns in that workspace.",
  "Pilot 的进化提案只基于这些真实运行记录。":
    "Pilot's evolution proposals are based only on these real runs.",
  "Pilot 记录": "Pilot",
  "Pilot 资源": "Pilot resources",
  "基线": "Baseline",
  "对比修改与单文件回退都以这个点为基准":
    "Change review and single-file revert compare against this point.",
  "回退前": "Before restore",
  "已回退。回退前的工作区已存为「回退前」快照，可再回退一次撤销。":
    "Restored. The workspace as it was before is saved as a \"Before restore\" snapshot, so you can undo by restoring it.",
  "Shell 前": "Before shell",
  "完整 shell 不受工作区路径限制，当前会话不是「全部自动」，所以需要你确认。经常无人值守时，可把本会话改为全部自动。":
    "A full shell is not limited to the workspace, and this session is not in Full auto, so it needs your confirmation. If you are often away, switch this session to Full auto.",
  "计划模式只允许只读命令；需要执行时请先退出计划模式。":
    "Plan mode allows read-only commands only; leave plan mode before running anything else.",
  "这是 Agent 读取 Pilot 自身运行记录与执行策略的系统级授权：只读、绑定本次运行、到期自动失效。批准后它只能通过 read_execution_records / read_system_strategy 读取所选范围，不能修改设置或提升权限；优化建议会先成为草稿，仍需你审核后启用。":
    "This grants the agent read-only access to Pilot's own run records and execution strategy. The grant is limited to this run and expires automatically. After approval it can only read the selected scope through read_execution_records / read_system_strategy; it cannot change settings or raise its permissions. Optimization proposals become drafts that you still review and enable.",
  "本会话之后的所有工具调用都不再逐次确认；工作区路径限制、受保护路径和拒绝规则仍然生效。":
    "Later tool calls in this session will not ask again; the workspace path jail, protected paths and deny rules still apply.",
  "改为全部自动并允许": "Switch to Full auto and allow",
  "允许无人值守的个人构建": "Allow unattended personal builds",
  "完全自主（放开全部限制）": "Full autonomy (lift all limits)",
  "开启后不再逐次询问：可访问任意网络，可在工作区外读取任意资源、数据与日志，可修改 Pilot 自身源码与 .pilot 配置（写入仍限于工作区和自身源码目录），可在无人值守时构建，并自动获得内视与自检权限。只在本会话为「全部自动」且 token 与步数上限都达标时生效；凭据、密钥、浏览器会话等隐私路径仍永远拒绝，每次越界都会写审计日志。":
    "No more per-call prompts: any network host, reading any resource, data or log outside the workspace, editing Pilot's own source and .pilot config (writes stay inside the workspace and Pilot's own source directory), unattended builds, plus automatic introspection and self-check access. It only takes effect when the session is in Fully automatic mode and both the token and step budgets are set high enough; credential, key and browser-session paths are still always refused, and every boundary crossing is written to the audit log.",
  "完全自主暂未生效：{v1}。补齐后自动生效，无需重新开启。":
    "Full autonomy is not active yet: {v1}. It turns on by itself once that is fixed; no need to toggle it again.",
  "默认审批模式不是「全部自动」":
    "the default approval mode is not Fully automatic (a session can still switch to it)",
  "token 总量上限低于 100000": "the token cap is below 100000",
  "步数上限低于 20 且不是「不限」": "the step cap is below 20 and not set to unlimited",
  "；": "; ",
  "自主探索学习": "Autonomous learning",
  "允许智能体从白名单公开站点只读搜集资料、自己决定做什么任务，并把来源、任务与阶段成果记在工作区的 .pilot/learning 账本里。开启后请求仍只允许 GET/HEAD：抓到的内容只落在工作区，任何上传、提交、发布、推送类命令都会被拒绝；每个阶段成果都要你点头才算完成。":
    "Let the agent read allowlisted public sites (GET/HEAD only), pick its own tasks, and record sources, tasks and stage results in the .pilot/learning ledger inside the workspace. Fetched content stays in the workspace, and any upload, submit, publish or push command is refused; every stage result still needs your approval.",
  "学习来源白名单": "Learning source allowlist",
  "学习探索期间让 shell 断网": "Cut shell network while learning is on",
  "默认关闭：学习的白名单只约束 learning_research，任务会话照你用下面的「沙箱网络」设置联网，安装依赖、访问接口都不受影响。开启后，学习探索开启期间 shell 沙箱拿不到网络，作为文本匹配之外的兜底。":
    "Off by default: the allowlist constrains learning_research only, while task sessions keep networking under your sandbox-network setting, so installing dependencies and calling APIs still work. Turn it on to give the shell no network whenever learning is enabled, as a second guard beyond command matching.",
  "一行一个主机名，子域自动包含（写 example.com 也涵盖 docs.example.com）。留空使用内置默认的公开文档站点。本机、内网与云元数据地址永远不在允许范围内。":
    "One hostname per line; subdomains are included (example.com also covers docs.example.com). Leave empty to use the built-in public documentation hosts. Localhost, private networks and cloud metadata addresses are never allowed.",
  "开启后，全部自动模式的会话在构建个人实验版（self-build、package:*、electron-builder）时不再逐次确认。构建会把可修改的源码变成可执行文件，只在你确实会离开电脑时开启；只读自动和逐条审批模式仍然需要确认。":
    "When enabled, Full auto sessions build a personal experimental build (self-build, package:*, electron-builder) without asking each time. A build turns editable source into a runnable program, so enable this only when you will actually be away; Read-only auto and Approve-each-call still ask.",
  "Shell 执行前创建回退点": "Create a checkpoint before shell commands",
  "Shell 解释器": "Shell interpreter",
  "Shell 运行模式": "Shell mode",
  "Token 预算已用尽，任务已停止。": "The token budget is exhausted; the task stopped.",
  "WSL 中的 bash": "bash in WSL",
  "Windows 下 run_shell 使用的解释器": "Interpreter used by run_shell on Windows",
  "Windows 版": "Windows",
  "tokens，超出部分会被自动收敛。": " tokens; anything beyond is trimmed automatically.",
  "· 需要 Node.js 22+ · 含部署示例": "· requires Node.js 22+ · includes deployment examples",
  "。连续 7 天未使用会自动失效。": ". Expires automatically after 7 days without use.",
  "一次": "once",
  "一次复盘最多读取 8 个目录。": "A review reads at most 8 directories.",
  "三级会话记录": "Three levels of session transcript",
  "上下文预算": "Context budget",
  "token 总量上限": "Token budget per task",
  "单次任务累计；不限制则跑满步数为止": "Counted across one task; unlimited runs to the step cap",
  "不限制": "No limit",
  "20 万": "200K",
  "60 万": "600K",
  "200 万": "2M",
  "token 总量上限需要是 0 或正整数（0 = 不限制）。": "The token budget must be 0 or a positive whole number (0 = no limit).",
  "上次任务没有正常结束": "The previous task did not finish cleanly",
  "上次运行停在：第 {v1} 步": "The last run stopped at step {v1}",
  "计划已完成 {v1}/{v2} 项": "{v1}/{v2} plan items done",
  "在设置里换一个有效的 API Key，然后继续。":
    "Replace the API key in Settings, then continue.",
  "账户余额不足，充值后再继续；重试不会改变结果。":
    "The account is out of balance. Top it up before continuing; retrying cannot fix it.",
  "账号无权使用这个模型，在设置里换模型或申请权限后再继续。":
    "This account may not use that model. Pick another model or request access, then continue.",
  "检查模型名称、API Key 与账户余额，改好后再继续。":
    "Check the model name, API key and account balance, then continue.",
  "模型额度已用尽，等额度重置或换模型后再继续；现在重试不会改变结果。":
    "This model's quota is used up. Wait for the reset or switch models, then continue; retrying cannot fix it.",
  "模型额度已用尽": "Model quota used up",
  "账户余额不足": "Account balance too low",
  "已完成的部分已保留在工作区，继续会接着计划往下走。":
    "Finished work is kept in the workspace; continuing picks up the remaining plan.",
  "已修复，继续": "Fixed, continue",
  "模型或账号配置需要处理": "The model or account settings need attention",
  "网络或服务端中断": "Network or server interruption",
  "重试通常即可恢复；继续前 Pilot 会先检查工作区现状。":
    "A retry usually recovers; Pilot checks the workspace first to avoid repeating finished steps.",
  "下载中": "Downloading",
  "下载中…": "Downloading…",
  "下载更新": "Download update",
  "不会修改当前生效版本，中文草稿需重新评审。":
    "The active version is unchanged; the Chinese draft needs a new review.",
  "不可用": "Unavailable",
  "不完整快照不能安全地回退文件": "An incomplete snapshot cannot safely restore files",
  "不完整：跳过": "Incomplete: skipped",
  "不自动拒绝": "Never auto-reject",
  "当前有 {v1} 个任务执行中。安装会退出 Pilot，可以等它们完成，或点「空闲时重启」让它自己装。":
    "{v1} task(s) are running. Installing quits Pilot; wait for them to finish, or use “Restart when idle” to let it install itself.",
  "个会话": " sessions",
  "个会话 ·": " sessions ·",
  "个过大或超出预算的文件": " files that were too large or over budget",
  "个工作区": " workspaces",
  "个工具": " tools",
  "个文件": " files",
  "本轮改动 {v1} 个文件": "{v1} files changed this turn",
  "本轮改动 1 个文件": "1 file changed this turn",
  "查看更多": "View all",
  "中": "medium",
  "中断": "interrupted",
  "中继器连接中": "Connecting to relay",
  "中继地址": "Relay URL",
  "为这个项目添加一个实用的新功能，先给出计划再实施":
    "Add a useful new feature to this project; plan first, then implement",
  "主项目": "Main project",
  "也可以从左上角切换工作区": "You can also switch workspaces from the top left",
  "事实": "fact",
  "二维码已过期": "QR code expired",
  "云服务器一键安装": "One-click cloud install",
  "交接修复": "Hand off fix",
  "仅在中途失败或达到步数上限时触发，正常完成的一轮不会自动继续":
    "Only after a mid-run failure or a step limit; a run that finished never auto-continues",
  "仅对话": "Chat only",
  "仅局域网": "LAN only",
  "仅文件": "Files only",
  "仍然启用": "still enable",
  "从上方选择一个会话，或打开一个会话后在「任务资源」里查看会话记录。":
    "Pick a session above, or open one and read its transcript in Task resources.",
  "从上次中断的地方继续，Pilot 会先检查工作区现状，避免重复已完成步骤。":
    "Continue from the interruption; Pilot checks the workspace first to avoid repeating finished steps.",
  "从中断处继续任务": "Resume task",
  "以下内容不会自动改变行为。记忆仅作参考；进化草稿需要在“进化”面板中审核并启用。":
    "The following does not change behavior automatically. Memory is reference only; evolution drafts must be reviewed and enabled in the Evolution panel.",
  "任务": "Task",
  "任务已停止。": "Task stopped.",
  "任务已暂停": "Task paused",
  "任务已暂停，可继续": "Task paused; can resume",
  "任务已暂停，可随时从断点继续。": "Task paused; resume anytime from the checkpoint.",
  "{v1} 个任务已完成，点开查看": "{v1} finished; open to review",
  "{v1} 个任务执行失败，点开查看": "{v1} failed; open to review",
  "{v1} 个任务已完成、{v2} 个失败，点开查看": "{v1} finished, {v2} failed; open to review",
  "跳到最早那个待查看的会话": "Jump to the oldest unread session",
  "这一轮已完成，点开查看结果": "This round finished; open to see the result",
  "这一轮以失败结束，点开查看原因": "This round failed; open to see why",
  "已完成待查看": "Finished · unread",
  "失败待查看": "Failed · unread",
  "任务执行中，完成后才能重启安装": "A task is running; install after it finishes",
  "任务执行中，结束后可编辑": "A task is running; edit after it finishes",
  "中途失败或撞上单轮步数上限时，自动从中断处继续，直到完成或达到上面的次数上限。正常完成的一轮不会自己再开一轮；手动暂停的会话也不会自动继续。":
    "After a mid-run failure or hitting the per-run step limit, continue automatically from the interruption until it completes or reaches the limit above. A run that finished is never continued again, and manually paused sessions are never resumed automatically.",
  "运行中：图片会随下一条排队消息发送": "Running: images are sent with the next queued message",
  "运行中：文件会随下一条排队消息作为参照发送":
    "Running: files are sent as references with the next queued message",
  "运行中：参照项目会随下一条排队消息发送":
    "Running: references are sent with the next queued message",
  "连同图片/参照一起插入当前任务，下一步生效":
    "Insert into the running task together with its images and references; applied at the next step",
  "当前任务运行中：这些文件会随下一条排队消息发送":
    "The current task is running: these files go with the next queued message",
  "附图 {v1} 张": "{v1} images attached",
  "{v1} 张图": "{v1} images",
  "份全局候选": " global candidates",
  "份草稿": " drafts",
  "优先级最高，不能被允许规则覆盖": "Highest priority; allow rules cannot override it",
  "会话": "Session",
  "会话不存在，可能已被删除": "Session not found; it may have been deleted",
  "会话已删除。": "Session deleted.",
  "会话索引": "Session index",
  "会话操作": "Session actions",
  "更多会话操作": "More session actions",
  "会话记录": "Session transcript",
  "收藏这个会话": "Favorite this session",
  "取消收藏这个会话": "Remove this session from favorites",
  "会话收藏": "Session favorites",
  "已加入会话收藏": "Added to session favorites",
  "已取消会话收藏": "Removed from session favorites",
  "没有匹配的收藏会话": "No matching favorite sessions",
  "还没有收藏的会话": "No favorite sessions yet",
  "换一个关键词，或清空搜索查看全部收藏。":
    "Try another keyword, or clear the search to see all favorites.",
  "在会话上点星标，就会收进这里，关掉这个项目也能回来。":
    "Star a session and it lands here, so you can come back after closing the project.",
  "从左侧选择一条收藏会话。": "Pick a favorite session on the left.",
  "当前会话": "Current session",
  "消息": "Messages",
  "更新于": "Updated",
  "低": "Low",
  "你写入": "You",
  "例如：评估 2026-11-10 的发布流程，重点检查版本号、签名和下载清单是否一致。":
    "e.g. review the 2026-11-10 release: version, signature and download manifest consistency.",
  "保存": "Save",
  "保存后会从这条消息重新生成，之后的回复会被丢弃。":
    "Saving regenerates from this message and discards later replies.",
  "保存后将清除 Key": "Saving will clear the key",
  "保存并重新生成": "Save and regenerate",
  "保存当前快照": "Save current snapshot",
  "保存设置": "Save settings",
  "修改": "Modified",
  "候选版本": "Candidate version",
  "候选版本已删除。": "Candidate version deleted.",
  "停止当前任务（不会自动继续）": "Stop the current task (no auto-continue)",
  "允许一次": "Allow once",
  "始终允许这条命令（仅完全匹配时）": "Always allow this exact command",
  "允许智能体执行带管道、重定向和变量的完整 shell 命令。每次调用都必须由你单独批准，即使会话已设为自动允许；shell 可以访问工作区之外的内容，请只对可信命令授权。关闭后，子智能体也不能自己跑白名单校验（run_check），改动会交回主智能体验证。":
    "Let the agent run full shell commands with pipes, redirects and variables. Every call needs your approval, even in auto mode; the shell can reach outside the workspace, so only authorize trusted commands. When this is off, subagents also lose their whitelisted checks (run_check) and hand verification back to the parent agent.",
  "允许沙箱内网络": "Allow network in sandbox",
  "允许规则": "Allow rules",
  "已记住的命令": "Remembered commands",
  "在审批中选择「始终允许」后，只有完全匹配的命令会自动放行。":
    "Commands you mark “Always allow” are auto-approved only when the command line matches exactly.",
  "还没有已记住的命令。": "No remembered commands yet.",
  "全部清除": "Clear all",
  "允许读取的目录": "Readable directories",
  "先从侧边栏选择一个本地文件夹。": "Pick a local folder in the sidebar first.",
  "先和 Pilot 完成一轮问答，再来查看。": "Finish one Q&A round with Pilot, then come back.",
  "先在左上角选择一个工作区，再查看它的工作区会话。":
    "Pick a workspace in the top left to view the sessions in it.",
  "先完成评估并生成报告": "Finish the review and generate a report first",
  "先梳理一下这个项目的结构、技术栈和启动方式":
    "First outline this project's structure, stack and startup steps",
  "先选择一个工作区": "Pick a workspace first",
  "先选择一个工作区。": "Pick a workspace first.",
  "先选择一个工作区，再新建复盘评估。": "Pick a workspace before starting a review.",
  "先配置 API Key": "Set an API key first",
  "全局": "Global",
  "全局候选版本已删除。": "Global candidate deleted.",
  "全局历史版本 ·": "Global history ·",
  "全局指令文件": "Global instructions file",
  "全局生效中": "Active globally",
  "全局画像": "Global profile",
  "全局会话": "All sessions",
  "全部": "All",
  "全部发送（": "Send all (",
  "全部发送这 {v1} 条待办？": "Send all {v1} todos?",
  "全部工作区": "All workspaces",
  "全部时间": "All time",
  "全部自动": "Full auto",
  "共": "Total",
  "关闭": "Close",
  "关闭时使用网络命名空间隔离。打开后无法阻止沙箱内程序外联，安全性会降低；需要联网安装依赖时再打开。":
    "Isolate with a network namespace when off. Turning it on lets sandboxed programs reach the network, which is less safe; enable it when installing dependencies.",
  "关闭更新面板": "Close update panel",
  "写入": "Write",
  "写入一条长期记忆，例如：这个项目使用 pnpm，不要用 npm；提交前必须运行 pnpm typecheck。":
    "Add a long-term memory, e.g. this project uses pnpm, not npm; run pnpm typecheck before committing.",
  "写入记忆": "Add memory",
  "写文件": "Write files",
  "分析中…": "Analyzing…",
  "切换到浅色模式": "Switch to light mode",
  "切换到深色模式": "Switch to dark mode",
  "深色模式": "Dark mode",
  "刚刚": "just now",
  "创建中…": "Creating…",
  "创建副本": "Duplicate",
  "删除": "Delete",
  "删除会话": "Delete session",
  "删除定时任务": "Delete scheduled task",
  "删除待办": "Delete todo",
  "删除这条待办？": "Delete this todo?",
  "删除这条指令？": "Delete this instruction?",
  "删除中…": "Deleting…",
  "已删除这条指令及其后的 {v1} 条消息。":
    "Deleted this instruction and the {v1} messages after it.",
  "这条指令之后的所有生成结果会一并删除。":
    "Everything generated after this instruction is deleted with it.",
  "确认后会删除这条指令和它之后的 {v1} 条消息，删除后无法恢复。":
    "Confirming deletes this instruction and the {v1} messages after it. This cannot be undone.",
  "确认后这条指令会被删除，无法恢复。":
    "Confirming deletes this instruction. This cannot be undone.",
  "工作区文件和检查点不会被删除。":
    "Workspace files and checkpoints are kept.",
  "删除草稿": "Delete draft",
  "删除记忆": "Delete memory",
  "删除这条项目记忆？Pilot 之后不会再使用它。":
    "Delete this project memory? Pilot will stop using it.",
  "别名": "Alias",
  "刷新": "Refresh",
  "加载中…": "Loading…",
  "加载更早消息": "Load earlier messages",
  "单次输出上限": "Max output tokens",
  "立即执行": "Run now",
  "立即开始这条排队任务": "Start this queued task now",
  "给这条排队任务加图片": "Add an image to this queued message",
  "即将自动拒绝": "Auto-rejecting soon",
  "历史版本 ·": "History ·",
  "参数": "Parameters",
  "参照": "Reference",
  "参照其他项目": "Reference other projects",
  "反思与提案": "Reflection and proposals",
  "反思结果按内容去重；同一条被反复推导出来时会累加复现次数，排名靠前。":
    "Reflections are deduplicated by content; every time the same lesson is re-derived its repeat count goes up and it ranks higher.",
  "反馈": "Feedback",
  "发送": "Send",
  "发送到当前会话": "Send to current session",
  "发送这条待办？": "Send this todo?",
  "发送前": "Before sending",
  "指令已删除。": "Instruction deleted.",
  "取消": "Cancel",
  "变更": "Changes",
  "变更审阅": "Change review",
  "变更审阅：比较并撤销本次会话修改的文件":
    "Change review: compare and undo files changed in this session",
  "另一个模型会话按 100 分制审查，≥ 75 分才自动启用。":
    "Another model session reviews on a 100-point scale; 75+ auto-enables it.",
  "只对": "Only for",
  "只汇总本次会话成功写入的文件 · 只读预览":
    "Only files successfully written in this session · read-only preview",
  "只看{name}会话": "Show only {name} sessions",
  "只看当前工作区": "Only current workspace",
  "只看当前工作区的历史会话，适合查阅这个项目自己的方案与约定。":
    "Only this workspace's history, for this project's own plans and conventions.",
  "只看执行中的会话": "Only running sessions",
  "只读": "Read-only",
  "只读复盘 ·": "Read-only review ·",
  "只读审查会话与代码，产出带分值的报告":
    "Read-only examination of sessions and code that ends in a scored report",
  "只读复盘评估": "Read-only review",
  "只读当前项目下的会话，范围最窄。":
    "Only sessions in the current project; the narrowest scope.",
  "只读自动": "Read-only auto",
  "只读预览 · 修改请通过对话完成":
    "Read-only preview · make changes through the conversation",
  "可回滚": "Rollback available",
  "可检索的会话": "Searchable sessions",
  "可读目录：": "Readable directories:",
  "可选。写清要评估的任务、时间范围或关注点，复盘会更聚焦。":
    "Optional. Describe the task, time range or focus to keep the review sharp.",
  "可选：给这次快照起个名字": "Optional: name this snapshot",
  "台": " phone(s)",
  "台手机是通过自建中继器配对的，但电脑当前没有填写中继地址， 这些手机会一直停在“正在连接”。填写地址后手机会自动恢复。":
    " phones were paired through your relay, but no relay URL is set on this desktop, so they stay on “connecting”. Set the URL and they recover automatically.",
  "台手机通过自建中继器配对；清空地址后它们将无法跨网络连接。":
    " phones are paired through your relay; clearing the URL cuts their cross-network access.",
  "启动安装程序并退出 Pilot": "Run the installer and quit Pilot",
  "启用": "Enable",
  "启用后从 .pilot/mcp.json 启动 stdio MCP 服务器，并把它们的工具提供给智能体。每个 MCP 工具调用仍然逐次审批；只在你信任该配置时开启。":
    "Start stdio MCP servers from .pilot/mcp.json and expose their tools to the agent. Every MCP tool call still needs approval; enable only for configs you trust.",
  "启用后运行 .pilot/hooks.json 中定义的 pre_tool / post_edit / stop 命令。Hook 使用参数数组执行、不经过 shell，但仍会以你的用户权限运行；只在你信任该工作区时开启。":
    "Run pre_tool / post_edit / stop commands from .pilot/hooks.json. Hooks run as argument arrays without a shell, but still with your user permissions; enable only for workspaces you trust.",
  "启用此全局版本": "Enable this global version",
  "启用此版本": "Enable this version",
  "命中": "Hits",
  "命中后总是人工确认": "Always ask before matching",
  "命令": "Command",
  "命令已经被 OS 沙箱限制时，不再逐次询问。显式询问/拒绝规则仍然优先。":
    "Commands already confined by the OS sandbox are not asked about again. Explicit ask/deny rules still win.",
  "回到最新": "Back to latest",
  "正文": "Body",
  "回复": "Reply",
  "回复中": "Replying",
  "回滚全局版本": "Roll back global version",
  "回滚到上一个全局版本？当前全局版本会退役，但不会被删除；所有工作区都会受到影响。":
    "Roll back to the previous global version? The current one is retired, not deleted; every workspace is affected.",
  "回滚到上一个已启用的版本？当前版本会退役，但不会被删除。":
    "Roll back to the previously enabled version? The current one is retired, not deleted.",
  "回滚到上一版本": "Roll back one version",
  "回退会覆盖工作区文件；未在快照中的文件会移到回退点目录，不会直接删除。":
    "A rollback overwrites workspace files; files missing from the snapshot move to the checkpoint folder instead of being deleted.",
  "回退点": "Checkpoint",
  "回退点保留数量": "Checkpoints kept",
  "回退点保留数量需要在 5 到 100 之间。":
    "Checkpoints kept must be between 5 and 100.",
  "回退点总空间上限": "Total checkpoint budget",
  "回退点总空间上限需要在 512 MB 到 20,480 MB 之间。":
    "The total checkpoint budget must be between 512 MB and 20,480 MB.",
  "快照跳过的路径": "Paths snapshots skip",
  "每行一条，只影响回退点：这些路径不会被扫描或保存，但仍可在文件树里查看和修改。构建缓存、临时目录、日志等生成物应写在这里。支持 * 通配（如 build-*），带 / 的路径从工作区根算起。tmp、.build、unpackage、logs、checkpoints 等常见生成目录已默认跳过；助手新建的目录若看起来是生成物，也会自动加进来。":
    "One per line, snapshots only: these paths are neither walked nor saved, but stay visible and editable in the file tree. Put generated output here (build caches, scratch directories, logs). * is a glob within one segment (build-*), and a path containing / starts at the workspace root. Common generated directories (tmp, .build, unpackage, logs, checkpoints) are skipped by default, and a directory the agent creates that looks generated is added automatically.",
  "回退点：恢复文件或对话": "Checkpoints: restore files or conversation",
  "图片": "Images",
  "图片未能显示": "Image could not be displayed",
  "在下一步将消息插入当前任务": "Insert the message into the current task on its next step",
  "扫码打开 Pilot Link，确认后即可配对。二维码一次性有效，过期请点「重新生成」。":
    "Scan to open Pilot Link and confirm to pair. The QR code is one-time; regenerate it after expiry.",
  "手机、浏览器和其他电脑上的客户端都可以接入这台电脑，继续会话、查看执行过程并审批工具调用。消息端到端加密。":
    "Phones, browsers and other computers can connect to this computer to continue sessions, watch execution and approve tool calls. Messages are end-to-end encrypted.",
  "在文件夹中显示": "Show in folder",
  "在每次 run_shell 执行前快照工作区文件，便于回退脚本造成的修改。仅在「每次写操作前」粒度下生效；快照排除 .git、node_modules 等大型目录。":
    "Snapshot workspace files before each run_shell so script changes can be rolled back. Only applies at the every-write granularity; .git, node_modules and other large directories are excluded.",
  "在线": "Online",
  "自动回退点": "Automatic checkpoints",
  "开启后按下面的粒度在运行过程中自动快照工作区；关闭后不再自动创建，手动创建与回退前的安全快照仍可用。大型工程关掉它可以明显减少每次开工前的等待。":
    "When on, the workspace is snapshotted automatically at the granularity below. When off, no automatic checkpoint is taken, while manual checkpoints and the safety snapshot before a restore still work. On a large project turning it off visibly shortens the wait before work starts.",
  "自动快照粒度": "Checkpoint granularity",
  "每次写操作前：运行前与每次 shell 前都拍，回退最细、也最慢。每轮一次：只拍运行前那一次，长轮次里的多次 shell 不再重复扫描。按间隔：两次自动快照至少隔下面的分钟数，间隔内直接跳过。":
    "Before every write: snapshot before the run and before each shell call — the finest rollback and the slowest. Once per run: snapshot only before the run, so repeated shell calls in a long turn no longer rescan. By interval: keep at least the given number of minutes between automatic snapshots and skip anything in between.",
  "每次写操作前": "Before every write",
  "每轮一次": "Once per run",
  "自动快照间隔": "Checkpoint interval",
  "两次自动快照之间的最小间隔（分钟，1–240）；仅「按间隔」粒度下生效。":
    "Minimum minutes between automatic snapshots (1–240); only used at the by-interval granularity.",
  "地址由 PILOT_RELAY_URL 环境变量指定，界面中的修改不会生效。":
    "The URL comes from PILOT_RELAY_URL; changes in the UI have no effect.",
  "域名": "Domain",
  "域名需已解析到这台服务器，并开放 80/443 端口。安装完成后把脚本输出的整条 wss:// 连接串（含 #k= 准入码）填到上方；准入码未强制时脚本会提示何时切换成强制。只想手动部署时，可下载 Linux 包按包内 README 操作。":
    "The domain must resolve to this server with ports 80/443 open. After installation, paste the whole wss:// connection string printed by the script (including the #k= admission code) above; while the code is not enforced, the script tells you when to switch it on. For a manual setup, download the Linux package and follow its README.",
  "· 已带准入码（#k=，不会显示在界面上）": "· Admission code present (#k=, never shown here)",
  "复制": "Copy",
  "复制环境": "Copy environment",
  "复制日志": "Copy logs",
  "打开日志": "Open logs",
  "还没有日志记录": "No log entries yet",
  "复制代码": "Copy code",
  "显示源码": "Show source",
  "回复目录": "Answer sections",
  "显示图表": "Show diagram",
  "正在绘制图表…": "Drawing diagram…",
  "图表将在回复完成后绘制": "The diagram is drawn once the reply finishes.",
  "图已省略末尾 {n} 行：那几行不是有效的图语法":
    "Diagram drawn without its last {n} line(s): those lines are not valid diagram syntax",
  "图表语法无法解析。": "The diagram syntax could not be parsed.",
  "图表未能渲染，已显示源码": "The diagram could not be rendered; showing the source",
  "第 {line} 行的节点文字里有未加引号的括号，用双引号包起来即可，例如 A[\"说明(补充)\"]":
    "Line {line} has unquoted parentheses in node text; wrap the label in double quotes, e.g. A[\"note (extra)\"]",
  "第 {line} 行的节点文字里有未加引号的竖线，用双引号包起来即可，例如 A[\"左|右\"]":
    "Line {line} has an unquoted pipe in node text; wrap the label in double quotes, e.g. A[\"left|right\"]",
  "放大查看图表": "Enlarge diagram",
  "点击放大查看": "Click to enlarge",
  "图表预览": "Diagram preview",
  "点击空白处或按 Esc 关闭": "Click the background or press Esc to close",
  "图片预览": "Image preview",
  "点击放大": "Click to enlarge",
  "放大查看图片": "Open a larger view",
  "关闭预览": "Close preview",
  "上一张": "Previous image",
  "下一张": "Next image",
  "复制命令": "Copy command",
  "复制失败，请稍后重试。": "Copy failed; try again later.",
  "复制失败": "Copy failed",
  "剪贴板不可用": "Clipboard is unavailable",
  "运行环境": "Runtime environment",
  "运行命令": "Run commands",
  "系统": "System",
  "内存": "Memory",
  "磁盘": "Disk",
  "本机资源使用": "Local resource usage",
  "CPU 占用：暂时读不到": "CPU usage: unavailable right now",
  "CPU 占用 {v1}%": "CPU usage {v1}%",
  "内存占用：暂时读不到": "Memory usage: unavailable right now",
  "内存 {v1} 已用 / {v2}，占 {v3}%": "Memory {v1} used of {v2} ({v3}%)",
  "工作区所在卷占用：暂时读不到":
    "Workspace volume usage: unavailable right now",
  "工作区所在卷 {v1} 已用 / {v2}，占 {v3}%":
    "Workspace volume {v1} used of {v2} ({v3}%)",
  "运行时": "Runtime",
  "CPU": "CPU",
  "无法读取运行环境": "Could not read the runtime environment",
  "工作区所在卷剩余空间不足 {v1}，安装依赖或构建可能因 ENOSPC 失败。":
    "Less than {v1} free on the workspace volume; installing dependencies or building may fail with ENOSPC.",
  "复制对话": "Copy chat",
  "已复制对话": "Chat copied",
  "复制相对路径": "Copy relative path",
  "复制这条消息": "Copy this message",
  "复制链接": "Copy link",
  "复盘": "Review",
  "复盘中": "Reviewing",
  "复盘会话不注册写入、命令、MCP 或记忆工具。结论只保存为记忆参考和未激活的进化草稿； 需要修改代码时，再用“交接修复”新建普通编码会话，按常规审批执行。":
    "Review sessions get no write, command, MCP or memory tools. Findings are stored only as memory reference and inactive evolution drafts; to change code, use “Hand off fix” to start a normal coding session under the usual approvals.",
  "复盘会话只注册读取工具：它读你选定范围内的会话记录、运行记录和代码，给出一份带分值的报告。结论只保存为记忆参考和未激活的进化草稿，不会自行改动行为；需要改代码时，再用“交接修复”新建普通会话。":
    "A review session gets read tools only: it reads sessions, run records and code within the scope you picked, then writes a scored report. Findings are kept as memory reference and an inactive evolution draft and never change behaviour on their own; to change code, use “Hand off fix” to start a normal session.",
  "复盘评估": "Review",
  "复盘会话已创建：只读读取源码和会话，不写入、不执行命令。":
    "Review session created: reads source and sessions only, no writes or commands.",
  "复盘只能读取这里选择范围内的会话记录和运行记录。":
    "A review can only read sessions and runs within the selected scope.",
  "复盘完成，没有新的可复用经验。":
    "Review finished; no new reusable lessons.",
  "复盘工具只能在这些目录内读取；第一个是主项目，也是文件工具的默认根目录。":
    "Review tools may read only inside these directories; the first is the main project and the default root for file tools.",
  "复盘报告": "Review report",
  "复盘模型": "Review model",
  "复盘还没有生成结构化报告，先完成评估再交接修复。":
    "The review has no structured report yet; finish it before handing off a fix.",
  "失败": "Failed",
  "失败、工具报错和负反馈后，结合具体报错自动复盘，把可复用经验写入项目记忆。":
    "After failures, tool errors or negative feedback, reflect on the actual error and write reusable lessons to project memory.",
  "字符": "characters",
  "安全": "Safe",
  "安全说明": "Security notes",
  "安装中": "Installing",
  "安装更新会退出 Pilot，当前界面会关闭并在安装完成后自动重新启动。确定继续吗？":
    "Installing the update quits Pilot; this window closes and reopens after installation. Continue?",
  "Pilot 安装在需要管理员权限的目录，安装时 Windows 会弹出授权框，请点「是」。想以后免确认，可把 Pilot 重装到当前用户目录。":
    "Pilot is installed in a folder that needs administrator rights, so Windows will ask for permission during install; click “Yes”. To avoid that, reinstall Pilot for the current user.",
  "这次安装会把 Pilot 迁移到当前用户目录，不再需要管理员授权；配对、会话和设置都会保留。旧的 Program Files 副本可以之后在「应用和功能」里手动卸载。":
    "This install moves Pilot to your user folder, so no administrator permission is needed. Pairing, sessions and settings are kept. You can uninstall the old Program Files copy later from Apps & features.",
  "完成": "Done",
  "完成更多真实任务后，Pilot 才能总结出可靠的改进。":
    "Complete more real tasks before Pilot can draw reliable conclusions.",
  "完成至少 3 次真实任务后，Pilot 才能提出第一份进化草稿。":
    "Pilot can propose its first evolution draft after at least 3 real tasks.",
  "定时任务": "Scheduled tasks",
  "审批超时": "Approval timeout",
  "审批超时需要在 0 到 3,600 秒之间。":
    "The approval timeout must be between 0 and 3,600 seconds.",
  "对比基线：本会话最早的保留快照 · 撤销按文件进行 · 已留 {v1} 条行级评论":
    "Baseline: the session's earliest kept snapshot · undo is per file · {v1} line comment(s)",
  "对比基线：本会话最早的保留快照 · 撤销按文件进行 · 鼠标移到差异行上可以留评论":
    "Baseline: the session's earliest kept snapshot · undo is per file · hover a diff line to comment",
  "新增行": "Added line",
  "删除行": "Removed line",
  "上下文行": "Context line",
  "第 {v1} 行": "line {v1}",
  "行内容：{v1}": "line text: {v1}",
  "在这一行留评论": "Comment on this line",
  "这一行有 {v1} 条评论": "{v1} comment(s) on this line",
  "删除这条评论": "Delete this comment",
  "这一行要怎么改？例如：这里少了一个判空，路径可能是 undefined。":
    "What should change here? For example: this needs a null check, the path may be undefined.",
  "添加评论": "Add comment",
  "评论已保存。": "Comment saved.",
  "已复制 {v1} 条评论。": "Copied {v1} comment(s).",
  "请按下面这些行级意见修改，改完告诉我每一处怎么改的：\n\n{v1}":
    "Please apply the line-level review comments below, then tell me what you changed at each spot:\n\n{v1}",
  "{v1} 条评论": "{v1} comment(s)",
  "未定位的评论（{v1}）": "Unanchored comments ({v1})",
  "这些评论所在的行已经不在当前差异里了（文件被撤销或又改过）。意见还留着，只是不再挂在某一行上。":
    "The lines these comments were written on are no longer in this diff (the file was reverted or edited again). The comments are kept, but no longer attached to a line.",
  "复制评论": "Copy comments",
  "按评论让 Pilot 继续改": "Ask Pilot to apply the comments",
  "尚未启用全局画像": "No global profile enabled yet",
  "尚未确认": "Not confirmed",
  "尚未连接": "Not connected",
  "已保存，但本机解不开，请重新填写":
    "Saved, but it cannot be decrypted on this computer; please fill it in again",
  "密钥无法解密": "The key cannot be decrypted",
  "还没有可用的 API Key，点击前往「模型」页填一个。":
    "No usable API key yet; click to fill one in on the Models page.",
  "还没有可用的 API Key，先在「模型」页填一个再发送。":
    "No usable API key yet; fill one in on the Models page before sending.",
  "已保存的 API Key 在本机解不开（换过电脑、重装或系统凭据被重置），请在「模型」页重新填一次。":
    "The saved API key cannot be decrypted on this computer (different machine, reinstall or reset system credentials); please fill it in again on the Models page.",
  "远程会话的历史消息不能在本机修改":
    "History of a remote session cannot be edited on this computer",
  "局域网直连": "Direct LAN",
  "终端字号": "Terminal font size",
  "放大字号": "Increase font size",
  "缩小字号": "Decrease font size",
  "重置字号": "Reset font size",
  "当前字号": "Current font size",
  "粘贴": "Paste",
  "清屏": "Clear screen",
  "重新连接": "Reconnect",
  "展开": "Expand",
  "详情": "Details",
  "工作区": "Workspace",
  "工作区 Hooks": "Workspace hooks",
  "工作区已移除。": "Workspace removed.",
  "工作区文件": "Workspace files",
  "工作区状态": "Workspace status",
  "工作区画像运行稳定后，可以点击“提升为全局候选”，让跨项目仍然成立的经验在所有工作区生效。":
    "Once the workspace profile is stable, click “Promote to global candidate” so lessons that hold across projects apply everywhere.",
  "已中断": "Interrupted",
  "已保存，下次配对生效。": "Saved; applies to the next pairing.",
  "已创建副本，可以从这里分叉尝试别的做法。":
    "Copy created; fork from here to try another approach.",
  "已创建普通编码会话，会先复核每条问题再修改。":
    "A normal coding session was created; each finding is verified before changes.",
  "已加入队列，当前任务结束后自动开始。":
    "Queued; starts when the current task finishes.",
  "已参照": "Referenced",
  "已发送": "Sent",
  "已加待办": "Added to todos",
  "已取消": "Cancelled",
  "已启用": "Enabled",
  "已回退。检查工作区状态后继续任务。":
    "Rolled back. Check the workspace before continuing.",
  "已复制": "Copied",
  "已把选中内容加入待办。": "Selection added to todos.",
  "选中内容": "Selected text",
  "选中后生成一套能直接用的应用；想改字段就让 Agent 在这个目录上改。":
    "Creates a ready-to-use app; ask the Agent to change fields in this directory later.",
  "已恢复": "Restored",
  "已截断": "Truncated",
  "已把定时任务转为待办。": "Scheduled task moved to todos.",
  "已把待办转为定时任务。": "Todo converted to a scheduled task.",
  "已把排队任务转为待办。": "Queued message moved to todos.",
  "已拒绝": "Denied",
  "这一轮被暂停或停止，命令没有执行完。": "The run was paused or stopped, so this command did not finish.",
  "已是最新": "Up to date",
  "已暂停": "Paused",
  "已暂停：点「继续」后按序开始": "Paused: runs in order after you press Continue",
  "已暂存改动": "Staged changes",
  "未开始：发一条消息或点「立即执行」": "Not started: send a message or press Run now",
  "已沉淀的草稿": "Saved drafts",
  "已移入回收目录": "Moved to the recycle folder",
  "已记录正反馈。": "Positive feedback recorded.",
  "已记录负反馈，Pilot 会复盘这次运行。":
    "Negative feedback recorded; Pilot will review this run.",
  "已退役": "Retired",
  "已配对设备": "Paired devices",
  "已配置": "Configured",
  "平均 tokens": "Avg tokens",
  "平均步数": "Avg steps",
  "建议已加入待办。": "Suggestion added to todos.",
  "建议：": "Suggestions:",
  "开发模式下不会执行安装": "Install is skipped in development mode",
  "开发模式下只验证下载与校验流程，不执行安装。":
    "In development mode only download and verification run; nothing is installed.",
  "开发版": "Dev build",
  "开发版：装在本机的自用构建，更新只从本机更新目录取，不联网":
    "Dev build: a local self-build; it updates only from the local update folder, never from a server",
  "取用本机构建": "Use local build",
  "开发版不请求任何更新服务器：检查、取包与校验都在本机完成。新的构建由 package-dev.mjs 出包后投放到本机更新目录，安装仍需要重启并手动确认。":
    "A dev build never contacts an update server: checking, copying and verifying all happen on this machine. package-dev.mjs drops each new build into the local update folder; installing still needs a restart and your confirmation.",
  "开启后即可配对": "Enable to start pairing",
  "会话结束回收进程": "Reap processes when a session ends",
  "默认开启：会话被删除、所属工作区被移除或数量超上限被裁剪时，把它启动的长驻进程（开发服务器、预览、监听脚本等）一并结束，不再占着端口。关掉后这些进程活到 Pilot 退出；改完开着的进程不受影响，只对之后结束的会话生效。":
    "On by default: when a session is deleted, its workspace is removed, or it is trimmed past the limit, its long-lived processes (dev servers, previews, watchers) are stopped too instead of holding the port. Turn it off and they live until Pilot exits; changing this never affects processes already running, only sessions that end afterwards.",
  "开启设备互联": "Enable device link",
  "开机自启": "Open at login",
  "默认开启：登录系统后自动启动 Pilot 并在托盘待命，手机重连时不用先去开电脑。关掉后不会再被打开。仅安装版生效，开发模式不写入系统自启项。":
    "On by default: launches Pilot into the tray when you sign in, so the phone can reconnect without opening the computer first. Once you turn it off it stays off. Installed builds only; development runs never register a login item.",
  "开始复盘": "Start review",
  "开始这个任务": "Start this task",
  "当前": "Current",
  "当前 v": "Current v",
  "当前任务": "Current task",
  "当前任务结束后自动开始": "Starts after the current task finishes",
  "当前会话的执行模式": "Execution mode for this session",
  "当前会话还没有可复制的内容。": "This session has nothing to copy yet.",
  "当前使用": "In use",
  "当前工作区": "Current workspace",
  "当前工作区尚未启用画像": "No profile enabled for this workspace",
  "当前工作区画像": "Current workspace profile",
  "当前版本": "Current version",
  "当前运行画像": "Current run profile",
  "当前通过自建中继器跨网络配对。":
    "Currently paired across networks through your relay.",
  "当前项目：": "Current project:",
  "待办": "Todos",
  "待办已加入队列，当前任务结束后自动开始。":
    "Todo queued; starts after the current task finishes.",
  "待办已发送。": "Todo sent.",
  "待发送图片": "Pending images",
  "待安装": "Ready to install",
  "思考": "Thinking",
  "思考过程": "Reasoning",
  "思考努力": "Reasoning effort",
  "越高推理越深入；默认按服务商设定（DeepSeek V4 默认 high）":
    "Higher lets the model reason longer before answering; Default leaves it to the provider (DeepSeek V4 defaults to high)",
  "最高": "Max",
  "展开查看完整思考": "Show the full reasoning",
  "展开查看完整说明": "Show the full note",
  "正在思考，内容会继续追加。": "Thinking — this keeps updating.",
  "这段思考已经结束。": "This reasoning is finished.",
  "恢复": "Restore",
  "我": "Me",
  "我的提问": "My questions",
  "所有会话的快照合计上限（MB）；超过后按时间淘汰最旧的回退点，每个会话至少保留一个":
    "Total snapshot budget (MB) across sessions; past it, the oldest checkpoints are evicted, keeping at least one per session",
  "所有工作区": "All workspaces",
  "所有工作区的新运行都会使用这个版本。":
    "New runs in every workspace use this version.",
  "所有工作区都会读取；编辑后新运行生效。项目专属规则仍写在各工作区的 PILOT.md / AGENTS.md。":
    "Read by every workspace; edits apply to new runs. Project rules still live in each workspace's PILOT.md / AGENTS.md.",
  "所有数据保存在本机，不需要账号或登录。":
    "All data stays on this machine. No account or login required.",
  "手动": "Manual",
  "手机与电脑之间使用 ECDH P-256 + HKDF + AES-256-GCM 端到端加密。中继器只转发密文， 无法读取会话、命令或 API Key；配对凭证保存在电脑用户数据目录，可随时在这里解除。":
    "Phone and desktop use ECDH P-256 + HKDF + AES-256-GCM end-to-end encryption. The relay forwards ciphertext only and cannot read sessions, commands or API keys; pairing credentials stay in the desktop user data directory and can be removed here anytime.",
  "手机与电脑需要连接同一个局域网。关闭电脑或退出 Pilot 后会自动断开。":
    "Phone and desktop must share a LAN. Closing the desktop or quitting Pilot disconnects them.",
  "手机可创建的工作区": "Workspaces the phone may create",
  "手机端默认只能在电脑已打开的工作区里新建会话。把目录授权在这里后， 手机可以在这些目录下新建子文件夹作为工作区；访问范围仍然限制在新工作区内。":
    "By default the phone can only start sessions in workspaces already open on the desktop. Authorize directories here and the phone may create subfolders there as workspaces; access stays confined to the new workspace.",
  "设备互联": "Device link",
  "设备互联已关闭": "Device link is off",
  "设备互联已开启": "Device link is on",
  "手机页面": "Mobile page",
  "打开": "Open",
  "打开会话": "Open session",
  "打开文件…": "Open file…",
  "打开文件夹": "Open folder",
  "打开本地工作区": "Open a local workspace",
  "打开这条提醒对应的会话": "Open the session this alert refers to",
  "打开定时任务": "Open scheduled tasks",
  "打开待办": "Open todos",
  "打开账号管理": "Open account manager",
  "打开产出质量": "Open output quality",
  "打开更新": "Open update",
  "打开目录": "Open directory",
  "执行中": "Running",
  "执行前创建。 快照排除": "Created before running. Snapshots exclude",
  "执行完成": "Completed",
  "执行模式 + 显式规则 + OS 沙箱。规则由程序强制执行，按“拒绝 → 询问 → 允许”匹配，拒绝规则和受保护路径在任何模式下都不能被覆盖。":
    "Execution mode + explicit rules + OS sandbox. The harness enforces deny → ask → allow; deny rules and protected paths cannot be overridden in any mode.",
  "执行过程": "Execution",
  "执行时间 {v1}": "Ran at {v1}",
  "扫描二维码配对": "Scan a QR code to pair",
  "手机请求连接这台电脑": "A phone wants to connect to this computer",
  "浏览器请求访问这台电脑": "A browser wants to access this computer",
  "确认之后这台浏览器才能打开工作台。":
    "This browser gets the workbench only after you confirm.",
  "浏览器": "Browser",
  "主机": "Host",
  "客户机": "Client",
  "身份": "Identity",
  "主机用户": "Host user",
  "浏览器页面必须与本机共用同一份会话、工作区与设置，因此浏览器访问固定为主机用户。":
    "A browser page has to share this computer's sessions, workspaces and settings, so browser access is always a host user.",
  "只给本人使用的浏览器放行。若你没有在别的设备上打开过这个地址，请选拒绝。":
    "Allow only a browser you opened yourself. If you did not open this address on another device, deny it.",
  "你可以随时在电脑上解除这次授权。":
    "You can revoke this access from the computer at any time.",
  "扫码不会自动配对：确认之后，这台手机才能读取会话、查看文件并驱动 Agent。":
    "Scanning does not pair on its own. Only after you confirm can this phone read sessions, view files and drive the agent.",
  "只在你本人刚刚扫描了电脑上的二维码时允许。若你没有拿出手机扫码，请选拒绝；拒绝后手机需要重新扫码。":
    "Allow only when you just scanned the QR code on this computer yourself. If you did not take out your phone, deny it; the phone then has to scan again.",
  "这台手机还可以随时在电脑上解除授权。":
    "You can revoke this phone from the computer at any time.",
  "这个配对请求已失效，请让手机重新扫码。":
    "That pairing request is no longer valid; scan the QR code again on the phone.",
  "允许连接": "Allow connection",
  "允许访问": "Allow access",
  "云端中继": "Cloud relay",
  "局域网": "Local network",
  "未知地址": "Unknown address",
  "未命名复盘": "Untitled review",
  "还没有复盘会话。新建一次后会出现在这里。":
    "No review sessions yet; start one and it shows up here.",
  "{v1} 秒后自动拒绝": "Auto-deny in {v1}s",
  "{v1} 秒": "{v1}s",
  "已超时": "Timed out",
  "已超时，将自动拒绝": "Timed out; the request will be denied",
  "扫码下载安卓 App。安装后打开 App，用里面的「扫一扫」扫描下方配对二维码；也可以直接用浏览器打开网页版。":
    "Scan to download the Android app. After installing, use its scanner on the pairing QR code below, or open the web version in a browser.",
  "配对二维码": "Pairing QR code",
  "点击放大二维码": "Click to enlarge the QR code",
  "放大配对二维码": "Enlarge the pairing QR code",
  "扫不上？点二维码放大": "Camera struggling? Click the QR code to enlarge it.",
  "点任意位置关闭": "Click anywhere to close",
  "把其他项目空间作为只读参照加入下一条消息，模型需要时会读取其中的文件。":
    "Add other projects as read-only references for the next message; the model reads their files when needed.",
  "把当前会话整理成「我的指令 → Pilot 回复」的轮次，支持检索并跳回原始消息。":
    "Turns this session into instruction → Pilot reply rounds, with search and jump-back.",
  "把想法交给 Pilot": "Hand the idea to Pilot",
  "拒绝": "Deny",
  "拒绝规则": "Deny rules",
  "按工作区筛选": "Filter by workspace",
  "按类别筛选": "Filter by kind",
  "按角色筛选": "Filter by role",
  "按时间筛选": "Filter by time",
  "换一个关键词，或清空搜索查看全部轮次。":
    "Try another keyword, or clear the search to see every round.",
  "换一个关键词，或者放宽工作区、角色和时间筛选。":
    "Try another keyword, or loosen the workspace, role and time filters.",
  "排队": "Queued",
  "排队中的任务": "Queued tasks",
  "排队任务的图片": "Image on the queued message",
  "控制": "Control",
  "控制设备": "Control device",
  "描述任务，Pilot 会读取工作区并自主执行…":
    "Describe a task; Pilot reads the workspace and works on its own…",
  "提升为全局候选": "Promote to global candidate",
  "提示词增补": "Prompt additions",
  "提示：记忆不是聊天记录。它应当简短、可复用，并且只描述跨任务仍然成立的偏好或约束。":
    "Tip: memory is not a chat log. Keep it short, reusable, and limited to preferences or constraints that hold across tasks.",
  "插入": "Insert",
  "插入当前任务，在下一步生效": "Insert into the current task, effective on its next step",
  "搜索会话、工作区或消息": "Search sessions, workspaces or messages",
  "搜索当前项目的历史会话…": "Search this project's history…",
  "搜索所有会话，例如：登录超时、部署脚本、鉴权方案":
    "Search all sessions, e.g. login timeout, deploy script, auth design",
  "搜索这个会话的提问与回复…": "Search this session's questions and replies…",
  "撤销此文件": "Undo this file",
  "撤销清除": "Undo clear",
  "收起": "Collapse",
  "收起底部菜单": "Collapse bottom menu",
  "展开底部菜单": "Expand bottom menu",
  "效率": "Efficiency",
  "文件": "Files",
  "文件 + 对话": "Files + chat",
  "文件快照保存在工作区之外；对话和文件可以分别回退。":
    "File snapshots live outside the workspace; conversation and files roll back independently.",
  "新会话默认执行模式": "Default mode for new sessions",
  "新增": "New",
  "新建": "New",
  "新建任务": "New task",
  "新建任务并完成对话后，消息会自动进入会话记录。":
    "Start a task and finish one exchange; messages enter the session transcript automatically.",
  "新建复盘评估": "New review",
  "新建普通编码会话处理报告中的问题":
    "Start a normal coding session to fix the reported issues",
  "无法读取更新状态，请稍后重试。": "Could not read the update state; try again later.",
  "无法预览": "Preview unavailable",
  "无需登录": "No login required",
  "旧版本保留为历史；效果变差可以一键退回。":
    "Older versions stay in history; roll back with one click if quality drops.",
  "时间": "Time",
  "显示": "Show",
  "显示全部会话": "Show all sessions",
  "显示待办面板": "Show the todo panel",
  "显示定时任务面板": "Show the scheduled tasks panel",
  "待办 / 定时任务 / 分批面板开关": "Todo / scheduled task / batches panel toggles",
  "面板": "Panels",
  "隐藏待办面板": "Hide the todo panel",
  "隐藏定时任务面板": "Hide the scheduled tasks panel",
  "隐藏分批任务面板": "Hide the batches panel",
  "显示分批任务面板": "Show the batches panel",
  "分批": "Batches",
  "分批任务": "Batched tasks",
  "待跑": "Waiting",
  "进行中": "Running",
  "已完成": "Done",
  "跳过": "Skip",
  "还没有分批计划": "No batch plan yet",
  "还没有分批计划：让 Pilot 用 plan_batches 把大任务拆成每批一次独立运行，它跑完一批会自动接着下一批。":
    "No batch plan yet: have Pilot split the work with plan_batches so each batch is its own run, and it starts the next one as soon as one finishes.",
  "第 {v1}/{v2} 批 · 进行中": "Batch {v1}/{v2} · running",
  "共 {v1} 批 · 完成 {v2} · 失败 {v3}": "{v1} batches · {v2} done · {v3} failed",
  "已完成 {v1} / 共 {v2} 批": "{v1} of {v2} batches done",
  "开始第 {v1} 批": "Start batch {v1}",
  "第 {v1} 批正在跑，结束后自动开始第 {v2} 批。":
    "Batch {v1} is running; batch {v2} starts when it ends.",
  "{v1} 个页面": "{v1} pages",
  "这一轮还在跑：这一批会在当前运行结束后开始。":
    "This run is still going: the batch starts once it ends.",
  "这一批已退回待跑，但当前运行还没结束，结束后会接着跑。":
    "This batch is back to waiting; it starts once the current run ends.",
  "清空分批计划？已完成与失败的记录也会一起清掉。":
    "Clear the batch plan? Finished and failed records are deleted too.",
  "且停且忘且随风": "Stop. Forget. Nothing.",
  "且行且看且从容": "Walk. Learn. Become.",
  "清空这份计划，已有的批次记录一起删掉":
    "Clear this plan and delete the recorded batches",
  "开着时：一批正常结束就自动发下一批，不需要人守在这里":
    "When on, a batch that ends normally starts the next one automatically; nobody has to stay here.",
  "自动推进已开": "Auto-advance on",
  "自动推进已关": "Auto-advance off",
  "回到待跑并立刻再试一次": "Back to waiting, then retry now",
  "这一批不跑了，标记为已跳过": "Skip this batch and mark it skipped",
  "暂停": "Pause",
  "暂停当前任务，可随时继续": "Pause the current task; resume anytime",
  "暂停当前任务？暂停后可随时点「继续」接着执行。":
    "Pause the current task? You can resume anytime with “Continue”.",
  "停止当前任务？停止后不会自动继续，需要重新发送。":
    "Stop the current task? It will not resume automatically; send a new message to continue.",
  "更新包通过 HTTPS 下载，并与清单中的 SHA-256 校验一致后才会提供安装入口。下载在后台进行， 不会中断当前会话；安装需要你手动确认。":
    "Updates download over HTTPS and only offer install after matching the manifest SHA-256. Downloads run in the background without interrupting the session; install needs your confirmation.",
  "支持增量更新时只下载变化的数据块；首次更新或服务器不支持时仍下载完整安装包。":
    "Incremental updates transfer only the blocks that changed; the first update, or a server without Range support, still downloads the full installer.",
  "更新可用": "Update available",
  "更新已下载，点击查看安装": "Update downloaded; click to install",
  "更早的 {v1} 项执行过程 · 展开": "{v1} earlier execution steps · expand",
  "更早 {v1} 条": "{v1} earlier",
  "更晚 {v1} 条": "{v1} later",
  "最多参照 8 个项目": "Up to 8 projects",
  "最多附图 {v1} 张": "Up to {v1} images",
  "一次最多上传 {v1} 个文件": "Up to {v1} files per upload",
  "松开即可附件：图片随消息发送，其它文件上传到工作区":
    "Drop to attach: images travel with the message, other files go into the workspace",
  "最大步数（软上限）": "Max steps (soft limit)",
  "最大步数需要在 {v1} 到 {v2} 之间（0 = 不限）。":
    "Max steps must be between {v1} and {v2} (0 = unlimited).",
  "0 = 不限 · 有进展时最多延展到 {v1} 步":
    "0 = unlimited · extends up to {v1} while progress continues",
  "最近 30 天": "Last 30 days",
  "最近 7 天": "Last 7 days",
  "最近会话": "Recent sessions",
  "有": "Yes",
  "未命名会话": "Untitled session",
  "线上正在跑": "Running on the remote machine",
  "停止": "Stop",
  "停止这条远程会话": "Stop this remote session",
  "未授权任何目录。手机端只能在电脑已打开的工作区里新建会话。":
    "No directories authorized. The phone can only start sessions in workspaces already open on the desktop.",
  "未暂存改动": "Unstaged changes",
  "未检查": "Not checked",
  "未知": "Unknown",
  "未知模型": "Unknown model",
  "未选择": "Not selected",
  "未选择会话": "No session selected",
  "未选择工作区": "No workspace selected",
  "未配置": "Not configured",
  "未配置中继地址；手机与电脑只能在同一局域网内连接。手机端要求 wss://。":
    "No relay URL; phone and desktop can only connect over the same LAN. The phone requires wss://.",
  "本地文件": "Local files",
  "本地": "Local",
  "{v1} 工作区 · {v2} 会话": "{v1} workspaces · {v2} sessions",
  "收起本地工作区与会话": "Collapse local workspaces and sessions",
  "展开本地工作区与会话": "Expand local workspaces and sessions",
  "本工作区的新运行会使用这个版本的提示词与策略。":
    "New runs in this workspace use this version's prompt and strategy.",
  "本机预览": "Local preview",
  "本次命令使用的 Shell 解释器": "Shell interpreter used for this command",
  "本次调用的耗时": "Time this call took",
  "该步骤没有落盘耗时，这里按消息时间差估算":
    "No duration was stored for this step; estimated from message timing",
  "本轮任务": "This task",
  "本轮计划": "This plan",
  "本轮分批": "This batch run",
  "第 {index} 批失败，链已停下": "Batch {index} failed, the chain stopped",
  "分批链已停下，还有 {count} 批没跑": "Chain stopped with {count} batches left",
  "分批全部结束": "All batches finished",
  "计划 {v1}/{v2} 完成": "Plan {v1}/{v2} done",
  "权限与沙箱": "Permissions and sandbox",
  "条命中": " hits",
  "条消息": " messages",
  "条消息前": " messages earlier",
  "条记录": " records",
  "条项目记忆": " project memories",
  "条全局记忆": " global memories",
  "查看": "View",
  "查看全局提示词增补": "View global prompt additions",
  "查看当前会话": "View current session",
  "查看报告": "View report",
  "查看提示词增补": "View prompt additions",
  "根因：": "Root cause:",
  "桌面通知": "Desktop notifications",
  "检查中": "Checking",
  "检查中…": "Checking…",
  "检查失败": "Check failed",
  "检查更新": "Check for updates",
  "检索所有工作区里的历史会话，找到结论、决策和原始消息并直接跳回。":
    "Search history across all workspaces; find conclusions, decisions and original messages, and jump straight back.",
  "网页服务": "Web service",
  "打开后，浏览器访问下面这个端口看到的就是当前窗口这套界面（会话、会话记录、设置都一样），操作与 `pilot serve` 启动的网页服务完全相同。服务只在本机与局域网内监听；关掉开关即停止。":
    "Once enabled, opening the port below in a browser shows exactly this window's interface (sessions, session transcript and settings included) and behaves like the web service `pilot serve` starts. It listens on this machine and the LAN only; switching it off stops it.",
  "开启网页服务": "Enable web service",
  "任一应用内的电脑都能用浏览器打开。若不打开这个开关，浏览器访问只能看到手机配对面板。":
    "Any computer on the same network can open it in a browser. With the switch off, a browser only finds the phone pairing panel.",
  "{v1} – {v2}，默认 {v3}": "{v1} – {v2}, default {v3}",
  "端口需要是 {v1} 到 {v2} 之间的整数。": "The port must be a whole number between {v1} and {v2}.",
  "访问地址": "Address",
  "保存后如果端口变了，旧地址会失效。": "If the port changes after saving, the old address stops working.",
  "保存设置后开始监听。": "Listening starts once you save the settings.",
  "已授权的网页": "Authorized pages",
  "浏览器每次申请并被允许访问都会留一条记录；关掉上面的开关会全部撤销，刷新页面需要重新申请。":
    "Every browser you approve leaves one record here. Switching the service off revokes all of them, so a refresh has to ask again.",
  "授权时间 {v1}": "Granted {v1}",
  "还没有网页授权记录。": "No authorized page yet.",
  "撤销": "Revoke",
  "模型": "Model",
  "可从下拉选择，也可直接手填": "Pick from the list or type the name yourself",
  "模型名称": "Model name",
  "模型列表": "Model list",
  "推荐": "Suggested",
  "已取到该地址的最新模型名": "Latest names fetched from this endpoint",
  "展开模型列表": "Show the model list",
  "刷新模型列表": "Refresh the model list",
  "用当前 Key 向厂商获取最新模型名": "Ask the provider for its current model names using this key",
  "正在获取模型列表…": "Loading the model list…",
  "没有匹配的模型，可直接手填": "No matching model; type the name directly",
  "已从 {v1} 取到最新模型名": "Latest names fetched from {v1}",
  "显示本机缓存的列表，点刷新可重新获取": "Showing the cached list; refresh to fetch again",
  "显示内置清单，填好 Key 后点刷新可取到最新模型名": "Showing the built-in list; add a key and refresh for the latest names",
  "（{v1} 个可选）": " ({v1} available)",
  "标签": "Tag",
  "最多四个字，如“个人”“公司A”": "Up to four characters, e.g. “Personal” or “Acme”.",
  "不超过四字": "Four characters max",
  "这个任务使用的会话模型": "Session model used by this task",
  "会话模型只影响这个任务，不会改统一设置":
    "The session model affects only this task; shared settings stay unchanged",
  "这个任务将使用「{v1}」": "This task now uses “{v1}”.",
  "这个任务已跟随全局会话模型":
    "This task follows the global session model again.",
  "跟随全局（{v1}）": "Follow global ({v1})",
  "跟随全局": "Follow global",
  "看差异": "View diff",
  "跟随全局会话模型": "Follow the global session model",
  "模型基于证据提出提示词增补和策略调整，而不是随意改写代码。":
    "The model proposes prompt additions and strategy changes from evidence, not arbitrary code rewrites.",
  "模型没有返回可见内容。": "The model returned no visible content.",
  "模型资源": "Model resources",
  "所有模型都从这里统一配置。会话、复盘和评估只引用资源；密钥仅保存在本机并加密。":
    "Configure every model here. Session, review and evaluation roles only reference resources; keys stay on this device and are encrypted.",
  "添加模型资源": "Add model resource",
  "已配置密钥": "Key configured",
  "缺少密钥": "Missing key",
  "会话模型": "Session model",
  "会话与复盘": "Chat and review",
  "会话模型用于普通对话与工具调用；复盘模型只在评审会话里使用。":
    "The chat model handles normal dialogue and tool calls; the review model is only used in review sessions.",
  "普通会话、分析和工具调用使用这个资源。":
    "Chats, analysis and tool calls use this resource.",
  "复盘会话使用；跟随会话模型时不需要单独配置。":
    "Used for review sessions; no separate setup is needed when following the session model.",
  "跟随会话模型": "Follow session model",
  "评估模型": "Evaluation models",
  "推荐两个独立模型": "Two independent models recommended",
  "默认第一评估和第二评估；可增加更多，也可减少到一个。未选择时由会话模型自评，不算独立评审。":
    "Defaults to a first and second evaluator; add more or reduce to one. With no selection the session model reviews itself, which does not count as independent review.",
  "选择模型资源": "Select a model resource",
  "添加评估模型": "Add evaluation model",
  "第一评估": "First evaluator",
  "第二评估": "Second evaluator",
  "第三评估": "Third evaluator",
  "第四评估": "Fourth evaluator",
  "第五评估": "Fifth evaluator",
  "第六评估": "Sixth evaluator",
  "未命名模型": "Unnamed model",
  "这张卡片要填写接口地址和模型名。":
    "This card needs an endpoint and a model name.",
  "接口地址必须是 http:// 或 https:// 地址：{v1}":
    "The endpoint must be an http:// or https:// address: {v1}",
  "至少要有一张卡片处于启用状态。": "Keep at least one card enabled.",
  "至少要保留一张已保存的模型卡片。":
    "Keep at least one saved model card.",
  "这张卡片已保存。": "Card saved.",
  "模型卡片已删除。": "Model card deleted.",
  "保存这张卡片": "Save this card",
  "请先保存这张模型卡片，再选择它。":
    "Save this model card before selecting it.",
  "保存会话与复盘": "Save session and review",
  "保存评估模型": "Save evaluators",
  "会话与复盘已保存。": "Session and review models saved.",
  "评估模型已保存。": "Evaluation models saved.",
  "同一个模型资源不能重复作为评估模型。":
    "The same model resource cannot be used as an evaluator twice.",
  "次完成": " completed",
  "次异常": " errors",
  "次运行": " runs",
  "正反馈": "Positive",
  "正在启动…": "Starting…",
  "正在执行": "Running",
  "正在检测运行环境…": "Detecting the runtime…",
  "正在检索…": "Searching…",
  "正在比较文件…": "Comparing files…",
  "正在理解任务": "Understanding the task",
  "正在读取回退点…": "Reading checkpoints…",
  "正在读取更新状态…": "Reading update state…",
  "正在载入…": "Loading…",
  "正确性": "Correctness",
  "步 ·": " steps ·",
  "步数": "Steps",
  "步数上限": "Step limit",
  "每个会话最多保留多少个文件快照": "File snapshots kept per session",
  "每个工作区独立保存会话、项目记忆和运行画像。移除工作区只清除 Pilot 的本地数据，不会删除文件夹。":
    "Each workspace keeps its own sessions, project memory and run profile. Removing one clears Pilot's local data only; the folder stays.",
  "每个目录都需要一个别名。": "Every directory needs an alias.",
  "每天": "Daily",
  "每次任务记录步数、工具错误、tokens 和你的反馈。":
    "Every task records steps, tool errors, tokens and your feedback.",
  "每次运行按类别配额挑选最有价值的记忆，而不是简单取最新几条。":
    "Each run picks the most valuable memories per category quota instead of simply taking the newest ones.",
  "每次运行前，项目记忆与全局记忆合并后放入系统提示。":
    "Before each run, project memory and global memory are merged into the system prompt.",
  "按进化机制的节奏自动完成提案、独立评审和启用；失败率明显上升时自动回滚。":
    "Runs proposal, independent review and activation on the evolution mechanism's cadence; a clear failure-rate regression rolls back automatically.",
  "自动运行系统进化": "Run system evolution automatically",
  "每行一条，例如 Bash(npm test:*) 或 Edit(src/**)":
    "One per line, e.g. Bash(npm test:*) or Edit(src/**)",
  "沙箱不可用：命令以普通权限运行，未沙箱化的 shell 始终逐次确认":
    "Sandbox unavailable: commands run with normal permissions, and unsandboxed shell always asks",
  "沙箱内命令自动放行": "Auto-approve commands in the sandbox",
  "没有匹配的会话。": "No matching sessions.",
  "没有执行中的会话。": "No sessions are running.",
  "没有发现需要处理的问题。": "No issues to fix.",
  "没有变化": "No changes",
  "没有可回滚的历史全局版本。": "No earlier global version to roll back to.",
  "没有可回滚的历史版本。": "No earlier version to roll back to.",
  "没有可显示的文本差异。": "No text diff to show.",
  "没有可用的基线快照，无法撤销": "No baseline snapshot; cannot undo",
  "没有待处理的候选版本": "No candidate versions pending",
  "没有打开的工作区": "No workspace open",
  "没有找到相关内容": "Nothing found",
  "没有找到相关对话": "No matching conversations",
  "没有输出": "No output",
  "测试中…": "Testing…",
  "测试连接": "Test connection",
  "消息命中": "Message hits",
  "消息投递方式": "Delivery",
  "添加图片": "Add images",
  "添加待办": "Add todo",
  "添加待办，Enter 保存": "Add a todo, Enter to save",
  "添加目录": "Add directory",
  "清空搜索": "Clear search",
  "清除": "Clear",
  "清除已发送": "Clear sent",
  "温度": "Temperature",
  "温度需要在 0 到 1 之间。": "Temperature must be between 0 and 1.",
  "点击“生成新版本”，Pilot 会分析近期运行并提出一份改进草稿。":
    "Click “Generate new version” and Pilot analyzes recent runs to propose an improvement draft.",
  "点击编辑": "Click to edit",
  "点击编辑排队内容": "Click to edit the queued message",
  "（仅图片）": "(image only)",
  "点击重命名": "Click to rename",
  "版本未知": "Version unknown",
  "状态": "Status",
  "独立只读评估：读取源码和会话记录，不改文件、不运行命令、不联网。":
    "Independent read-only review: reads source and sessions, changes nothing, runs nothing, no network.",
  "独立评审": "Independent review",
  "独立评审通过": "Independent review passed",
  "生成中文版": "Generate Chinese version",
  "生成二维码": "Generate QR code",
  "生成二维码后，用手机扫描即可打开 Pilot Link。":
    "Once generated, scan the QR code with your phone to open Pilot Link.",
  "生成新版本": "Generate new version",
  "生效。画像按工作区保存，切换工作区会看到各自的版本。":
    " takes effect. Profiles are stored per workspace; switching shows each one's version.",
  "生效中": "Active",
  "用会话最早的快照恢复这个文件": "Restore this file from the session's earliest snapshot",
  "这个文件由终端命令修改，撤销会整文件覆盖":
    "A shell command changed this file, so undoing overwrites the whole file",
  "终端": "shell",
  "用户创建": "Created by you",
  "用户发送的图片": "Images you sent",
  "由工作区提升": "Promoted from a workspace",
  "多工作区提炼": "Merged from several workspaces",
  "电脑标识": "Desktop ID",
  "主题模式": "Theme mode",
  "界面模式": "Interface mode",
  "日常": "Everyday",
  "专业": "Advanced",
  "只显示常用设置，其余收起来。":
    "Shows only the settings you use often.",
  "显示全部设置与运行细节。":
    "Shows every setting and every run detail.",
  "切到「专业」随时找回，能力一项没少。":
    "Switch to Advanced to get anything back; no capability is removed.",
  "深色": "Dark",
  "浅色": "Light",
  "字号": "Text size",
  "标准": "Standard",
  "大": "Large",
  "特大": "Extra large",
  "只放大文字，按钮和间距保持不变；标准就是原来的字号。":
    "Text only; buttons and spacing stay the same. Standard is the original size.",
  "任务完成、运行失败或等待审批时提醒你；桌面通知与邮件通知都在这里。":
    "Get a reminder when a run finishes, fails or waits for approval; desktop and email notifications both live here.",
  "任务完成不弹通知：侧栏该会话挂「已完成待查看」，顶部还有一条「N 个任务已完成」。":
    "Finished runs never pop up: the session row gets a “done, not seen” badge and a line at the top counts them.",
  "界面语言": "Interface language",
  "的窗口为": " has a context window of",
  "目录别名": "Directory alias",
  "目录别名不能重复，工具靠它区分根目录。":
    "Directory aliases must be unique; tools use them to identify roots.",
  "真实运行": "Real runs",
  "会话层级": "Session levels",
  "移到待办，确认后手动发送": "Move to todos; send manually after confirming",
  "移除": "Remove",
  "移除参照": "Remove reference",
  "移除图片": "Remove image",
  "移除工作区": "Remove workspace",
  "默认工作区不能移除：它是「新建任务」的落点。要更换，请在设置 → 工作区里改默认位置。":
    "The default workspace cannot be removed: it is where new tasks land. To change it, point the default at another workspace in Settings → Workspace.",
  " · 默认工作区": " · default workspace",
  " 默认工作区不能移除，可以在设置 → 工作区里换成另一个。":
    " The default workspace cannot be removed; point it at another workspace in Settings → Workspace.",
  "默认工作区不能移除，只能改到别的工作区":
    "The default workspace cannot be removed; point the default at another workspace instead",
  "改默认工作区…": "Change default workspace…",
  "只清掉 Pilot 里的会话、记忆与运行记录，不删磁盘文件夹":
    "Only clears this workspace's sessions, memory and run records inside Pilot; the folder on disk is kept",
  "移除授权": "Remove authorization",
  "移除这个目录": "Remove this directory",
  "稍后一次": "Later once",
  "指定时间": "At a set time",
  "固定间隔": "Fixed interval",
  "改时间": "Change time",
  "选一个执行时间": "Pick a run time",
  "执行时间要晚于现在": "The run time must be in the future",
  "{v1} 执行一次": "Runs once at {v1}",
  "从保存时刻起每 {v1} 分钟执行一次": "Runs every {v1} minutes from the moment it is saved",
  "间隔至少 1 分钟": "The interval must be at least 1 minute",
  "定时任务时间已更新。": "Scheduled task time updated.",
  "到点要做什么": "What should it do when it fires?",
  "第": "Round ",
  "等大型目录，也不追踪工作区外的副作用。":
    " and other large directories, and does not track side effects outside the workspace.",
  "等待批准": "Waiting for approval",
  "最近的复盘会话": "Recent review sessions",
  "系统语言：{locale}": "System language: {locale}",
  "继续": "Continue",
  "继续补充任务；可排队，或插入当前任务在下一步生效…":
    "Add another task; queue it, or insert it into the current task for its next step…",
  "综合分": "Overall score",
  "编辑": "Edit",
  "编辑并重新生成": "Edit and regenerate",
  "编辑这条消息": "Edit this message",
  "置信度": "Confidence",
  "自动与学习": "Automation and learning",
  "自动复盘": "Auto review",
  "自动复盘、自动进化、探索学习与质量闸门":
    "Auto review, auto evolution, autonomous learning and the quality gate",
  "自动快照在每次发送任务前创建；开启后也会在":
    "Checkpoints are created before each task; when enabled, also before",
  "自动继续次数上限": "Auto-continue limit",
  "自动继续次数需要在 1 到 10 之间。":
    "The auto-continue limit must be between 1 and 10.",
  "自动（优先 Git Bash，其次 WSL，最后 cmd）":
    "Auto (Git Bash, then WSL, then cmd)",
  "自动（可用时启用）": "Auto (enabled when available)",
  "自学习循环": "Self-learning loop",
  "自建中继器": "Self-hosted relay",
  "中继服务器": "Relay server",
  "中继方式": "Relay mode",
  "官方中继": "Official relay",
  "空闲 {v1} 位": "{v1} slots free",
  "容量未知": "Capacity unknown",
  "中继器待命": "Relay ready",
  "中继器已连接": "Relay connected",
  "重新查询容量": "Check capacity again",
  "官方中继共 {v1} 条通道，已用 {v2} 条。":
    "The official relay has {v1} channels, {v2} in use.",
  "没有取到官方中继的容量信息，可能是网络不通或中继未升级。":
    "Could not read the official relay's capacity; the network may be blocked or the relay is not upgraded.",
  "无需自建服务器，点一下即保存生效；只转发端到端加密的密文。":
    "No server to run: one click saves and activates it; it forwards end-to-end encrypted ciphertext only.",
  "不经过任何中继，手机与电脑必须连接同一个局域网。":
    "No relay at all; the phone and desktop must be on the same LAN.",
  "填写自己部署的中继地址，可带 #k= 准入码。":
    "Enter your own relay URL, optionally with a #k= admission code.",
  "手机与电脑不在同一网络时需要中继：直接用官方中继（推荐），或部署你自己的 Pilot Link 中继器。两者都只按房间转发端到端加密的密文，不保存会话。":
    "Different networks need a relay: use the official relay (recommended), or deploy your own Pilot Link relay. Both forward end-to-end encrypted ciphertext per room and store no sessions.",
  "手机与电脑可以不在同一网络。中继器只转发端到端加密的密文；关闭电脑或退出 Pilot 后会断开。":
    "Phone and desktop can be on different networks. The relay forwards end-to-end encrypted ciphertext only; closing the desktop or quitting Pilot disconnects them.",
  "开启后 Pilot 会在本机启动配对服务。同一局域网可直接连接，跨网络可选用官方中继或自建中继器。":
    "Enabling starts the pairing service on this machine. The same LAN connects directly; across networks, use the official relay or a self-hosted one.",
  "自我进化": "Evolution",
  "自我进化版本已更新。": "Evolution version updated.",
  "至少保留一个可读取的目录。": "Keep at least one readable directory.",
  "至少需要 3 次运行记录": "At least 3 runs required",
  "草稿不会影响运行，除非通过评审或被你手动启用。":
    "Drafts do not affect runs unless reviewed or manually enabled.",
  "角色": "Role",
  "解除配对": "Unpair",
  "计划": "Plan",
  "让 Pilot 基于近期运行提出改进": "Ask Pilot to propose improvements from recent runs",
  "让 Pilot 复盘这次运行，提炼可复用的经验":
    "Ask Pilot to review this run and extract reusable lessons",
  "让 Pilot 重新生成这条回答": "Ask Pilot to regenerate this answer",
  "记录下一步，稍后一键发送": "Capture the next step; send it later in one click",
  "记忆": "Memory",
  "记录": "Transcript",
  "改动": "Changes",
  "会话记忆": "Session memory",
  "选择会话后，这里会列出这轮任务用到的项目记忆。":
    "Pick a session to list the project memory that task used.",
  "没有匹配的记忆": "No matching memory",
  "这个会话还没有记忆": "This session has no memory yet",
  "换一个关键词，或清空搜索查看全部条目。":
    "Try another keyword, or clear the search to see every entry.",
  "运行会把工作区里相关的记忆写进提示词，Pilot 也可以用 remember 记录新事实。":
    "Runs feed relevant workspace memory into the prompt; Pilot can also record new facts with remember.",
  "本会话写入": "Written in this session",
  "没有匹配的记忆，清空搜索可查看这个会话的全部记忆。":
    "No matching memory; clear the search to see all of this session's memory.",
  "从左侧选择一条记忆查看内容。": "Pick a memory on the left to read it.",
  "本轮提示词已注入": "Injected into this run's prompt",
  "删除这条记忆": "Delete this memory",
  "删除这条记忆？Pilot 之后不会再使用它。":
    "Delete this memory? Pilot will stop using it.",
  "提示词注入 {v1} 次 · 复现 {v2} 次":
    "Injected {v1} times · reinforced {v2} times",
  "你写入的长期偏好": "Your stored preference",
  "运行复盘产生": "From a run review",
  "Pilot 运行时记录": "Recorded by Pilot at runtime",
  "打开项目记忆": "Open project memory",
  "项目记忆按工作区共享 · 这里只列出本会话用到的条目":
    "Project memory is shared per workspace; only entries this session used are listed here",
  "搜索本会话的记忆": "Search this session's memory",
  "不变量": "Invariant",
  "验证路径": "Verification",
  "走不通的路": "Dead ends",
  "代码事实": "Code facts",
  "环境约束": "Environment",
  "用户偏好": "User preference",
  "废弃方案": "Abandoned",
  "记忆如何工作": "How memory works",
  "设置": "Settings",
  "打开设置": "Open settings",
  "打开自愈记录": "Open the self-heal log",
  "双击顶栏切换全屏": "Double-click the title bar to toggle full screen",
  "全屏": "Full screen",
  "退出全屏": "Exit full screen",
  "设置已保存。": "Settings saved.",
  "证据": "Evidence",
  "证据受阻": "Evidence blocked",
  "评估中，尚未生成报告": "Review in progress; no report yet",
  "评估目标": "Review objective",
  "询问规则": "Ask rules",
  "语言": "Language",
  "请开始复盘评估。先核对可读目录与会话证据，再按报告协议输出结构化结论。":
    "Start the review. Check the readable directories and session evidence first, then output structured findings per the report protocol.",
  "读取中…": "Reading…",
  "调用工具": "Tool calls",
  "负反馈": "Negative",
  "超时后自动拒绝；0 表示一直等待":
    "Auto-reject after the timeout; 0 waits indefinitely",
  "跟随系统": "Follow system",
  "跨所有工作区生效。由工作区画像提升而来，评审通过后仍需你手动启用，避免一个项目的经验影响所有项目。":
    "Applies to every workspace. Promoted from a workspace profile; even after review you must enable it manually so one project's lessons do not affect all.",
  "跨项目对比同类问题的历史会话。只读取，不修改。":
    "Compare similar past sessions across projects. Read-only.",
  "跳到原始消息": "Jump to original message",
  "跳到等待审批的会话": "Jump to the session waiting for approval",
  "转为定时任务": "Convert to scheduled task",
  "转待办": "Convert to todo",
  "轮": " rounds",
  "轮对话": " rounds",
  "软件更新": "Software update",
  "载入中…": "Loading…",
  "载入会话…": "Loading session…",
  "载入执行过程": "Load execution steps",
  "这一轮的执行过程尚未载入，展开即可查看。":
    "This run's execution steps are not loaded yet; expand to fetch them.",
  "正在载入执行过程…": "Loading execution steps…",
  "这一轮的执行过程已经不在会话记录里了。":
    "This run's execution steps are no longer in the session record.",
  "未加载": "Not loaded",
  "{v1} 项步骤": "{v1} steps",
  "输出": "Output",
  "边界：": "Boundaries:",
  "达到步数上限": "Step limit reached",
  "达到步数上限，任务已暂停。": "Step limit reached; the task is paused.",
  "运行中": "Running",
  "运行中的进程": "Running processes",
  "关闭这个进程，并通知智能体": "Close this process and tell the agent",
  "关闭 {label}": "Close {label}",
  "已运行 {time}": "up {time}",
  /* 详情弹层用「不到 1 分钟」而不是「刚刚启动」：两处都拼在「已运行 {time}」里。 */
  "不到 1 分钟": "under a minute",
  "展开进程列表": "Expand the process list",
  "收起进程列表": "Collapse the process list",
  "查看 {label} 的详情": "Show details for {label}",
  "进程详情": "Process details",
  "进程号": "PID",
  "工作目录": "Working directory",
  "启动时间": "Started",
  "命令行": "Command line",
  "复制输出": "Copy the output",
  "已就绪": "Ready",
  "已退出（代码 {code}）": "Exited (code {code})",
  "只显示最后 {n} 行": "Showing the last {n} lines",
  "还没有输出": "No output yet",
  "结束进程": "Stop process",
  "{n} 分钟": "{n} min",
  "{n} 小时 {m} 分": "{n} h {m} min",
  "运行中遇到工具报错会先即时反思并调整方案；失败、工具报错或负反馈后还会结合报错细节自动复盘。":
    "Tool errors during a run trigger immediate reflection and a plan adjustment; failures, tool errors and negative feedback also trigger a review with the actual error details.",
  "运行参数": "Run parameters",
  "档位": "Tier",
  "只调预算，不换模型": "Changes the budget, not the model",
  "快速": "Quick",
  "深度": "Deep",
  "允许改动文件": "Allow file changes",
  "关闭后写文件与打补丁一律拒绝，只读分析仍可用；全部自动模式也绕不过它。":
    "When off, writing files and applying patches are refused; read-only analysis still works. Even full-auto mode cannot bypass it.",
  "运行复盘": "Run review",
  "运行失败": "Run failed",
  "运行样本": "Run samples",
  "运行证据": "Run evidence",
  "运行项目测试，定位并修复所有失败项":
    "Run the project tests, find and fix every failure",
  "返回": "Back",
  "三步开始使用 Pilot": "Get started in three steps",
  "跳过引导": "Skip tour",
  "配置 API Key": "Set an API key",
  "模型凭据本地加密保存，不注册、不登录。":
    "The key is encrypted on this computer. No sign-up, no login.",
  "选择工作区": "Pick a workspace",
  "Pilot 只在这个文件夹里读写文件、执行命令。":
    "Pilot only reads, writes and runs commands inside this folder.",
  "跑一个只读示例": "Run a read-only sample",
  "只读示例": "Read-only samples",
  "点一下就开始：只读档位运行，不改动任何文件":
    "Click one to start: it runs in read-only mode and changes no files",
  "配置 API Key 后即可运行": "Configure an API key to run it",
  "先看清这个项目": "See what this project is",
  "列出目录与说明，讲清这是什么项目、怎么启动":
    "Lists the tree and docs, then explains what it is and how to start it",
  "走读一个核心文件": "Walk through one core file",
  "讲清它做什么、被谁调用、改动时要注意什么":
    "Explains what it does, who calls it and what to watch out for",
  "找出三处值得改进的地方": "Find three things worth improving",
  "只读点评，按影响大小排序": "Read-only critique, ordered by impact",
  "在只读档位下读一遍工作区，不写入、不执行命令。":
    "Pilot reads the workspace in read-only mode: no writes, no commands.",
  "去配置 API Key": "Set an API key",
  "跑一个只读示例任务": "Run a read-only sample task",
  "正在创建示例会话…": "Creating the sample session…",
  "示例会话处在只读档位，可以之后在会话栏改回常用模式。":
    "The sample session stays in read-only mode; you can switch it back from the session bar.",
  "首启引导还没走完": "Setup isn't finished yet",
  "回到引导": "Back to setup",
  "还没有会话。点击「新建任务」开始。": "No sessions yet. Click “New task” to start.",
  "还没有其他项目。先在侧栏打开另一个工作区，再回来添加参照。":
    "No other projects yet. Open another workspace in the sidebar, then come back to add references.",
  "还没有可检索的会话": "No searchable sessions yet",
  "还没有启用的运行画像。Pilot 会在累计运行后提出候选版本，经独立评审后再启用。":
    "No run profile enabled yet. Pilot proposes candidates after enough runs; they enable after independent review.",
  "还没有回退点。发送一次任务或手动保存一个快照。":
    "No checkpoints yet. Send a task or save a snapshot manually.",
  "还没有工作区": "No workspaces yet",
  "还没有工作区。点击上方的文件夹按钮打开一个本地项目。":
    "No workspace yet. Click the folder button above to open a local project.",
  "还没有手机完成配对。": "No phone paired yet.",
  "还没有运行记录": "No runs yet",
  "还没有选中的会话": "No session selected yet",
  "还没有选择会话": "No session selected yet",
  "还没有选择工作区": "No workspace selected yet",
  "还没有记忆": "No memory yet",
  "这个会话没有可审阅的文件变更": "No reviewable file changes in this session",
  "这个会话还没有产出文件": "This session has not produced files",
  "这个会话还没有可检索的对话": "This session has no searchable conversation",
  "这个工作区还没有会话": "This workspace has no sessions yet",
  "这个工作区还没有自己的运行画像；画像按工作区保存，其他工作区的版本不会显示在这里。 累计至少 3 次真实任务后，可以手动生成第一份候选版本。":
    "This workspace has no run profile yet; profiles are per workspace, so others do not appear here. After at least 3 real tasks you can generate the first candidate manually.",
  "这个文件夹是空的": "This folder is empty",
  "这次回答不够好": "This answer was not good enough",
  "这次回答有帮助": "This answer was helpful",
  "进化": "Evolution",
  "进化草稿": "Evolution draft",
  "适用于 Ubuntu / Debian 云服务器。填写域名与邮箱后复制命令，在服务器上以 root 执行；脚本会安装 Node.js、中继器、systemd 与 nginx，并申请 HTTPS 证书。":
    "For Ubuntu / Debian cloud servers. Enter the domain and email, copy the command and run it as root; the script installs Node.js, the relay, systemd and nginx, and obtains an HTTPS certificate.",
  "选择一个会话后，这里会列出 Pilot 写入或修改过的文件。":
    "Select a session to list files Pilot wrote or modified.",
  "选择一个工作区后，Pilot 会为它维护独立的项目记忆。":
    "Select a workspace and Pilot keeps its own project memory.",
  "选择一个本地文件夹，Pilot 才能开始工作。":
    "Select a local folder before Pilot can start.",
  "选择会话": "Select session",
  "选择工作区文件夹": "Select workspace folder",
  "选择手机可创建的工作区目录": "Choose directories the phone may use",
  "选择文件夹": "Select folder",
  "逐条审批": "Ask each time",
  "通知": "Notifications",
  "通过": "Pass",
  "邮箱": "Email",
  "配置 API Key 后发送任意消息即可开始评估。":
    "Set an API key, then send any message to start the review.",
  "重启并安装": "Restart and install",
  "重新启用": "Re-enable",
  "重新检查更新": "Check for updates again",
  "重新生成": "Regenerate",
  "重试": "Retry",
  "错误": "Error",
  "长任务自动继续": "Auto-continue long tasks",
  "平台只有一个账号也要先确认": "Confirm the account even when a platform has only one",
  "会话 {v1} 正在用": "Session {v1} is using it",
  "窗口被会话 {v1} 从 {v2} 起占着": "Window held by session {v1} since {v2}",
  "接管这个窗口": "Take over this window",
  "已接管「{v1}」的窗口，原会话再来操作时会先看到占用提示。":
    "Took over the window of {v1}; the previous session now gets a busy notice when it tries to use it.",
  "关闭时，某个平台只登记了一个账号就自动用它；开启后，没有在本会话显式绑定过账号时一律先问一句再动手。发内容是撤不回来的动作，账号多起来时建议开启。":
    "When off, the single registered account of a platform is used automatically. When on, nothing runs until the account is explicitly bound in this session, even if that platform has only one. Publishing cannot be undone, so it is worth turning on once you manage several accounts.",
  "截图视觉反馈": "Screenshot vision feedback",
  "智能体截图后，把压缩图片作为观察结果发给模型检查界面。若模型端点拒绝图片输入会自动退回文字；关闭后只保存截图，不发送图片。":
    "After a screenshot, send the compressed image to the model as an observation so it can check the UI. Endpoints that reject image input fall back to text automatically; when off, screenshots are only saved to disk.",
  "长期上下文": "Long-term context",
  "问题与建议 ·": "Issues and suggestions ·",
  "间隔": "Interval",
  "阅读 README 和核心代码，指出三个最值得改进的地方":
    "Read the README and core code, and point out the three most worthwhile improvements",
  "需要你的确认": "Needs your confirmation",
  "需要确认：{v1}（{v2}）": "Needs confirmation: {v1} ({v2})",
  "需要先配置 API Key": "Set an API key first",
  "需要处理": "Needs attention",
  "项目": "Project",
  "工作区会话": "Workspace sessions",
  "项目记忆": "Project memory",
  "项目记忆已更新。": "Project memory updated.",
  "频率": "Frequency",
  "高": "High",
  "默认值适合大多数任务；增大上下文会消耗更多 tokens。当前模型":
    "Defaults suit most tasks; a larger context costs more tokens. The current model",
  "（未指定）": "(not specified)",
  "（空指令）": "(empty instruction)",
  "第 {v1} 条指令": "Instruction {v1}",
  "（这一轮还没有回复）": "(no reply in this round yet)",
  " · {v1} 处修改": " · {v1} edits",
  " · 目标：{v1}": " · Objective: {v1}",
  " · 显示最近 {v1} 轮": " · showing the latest {v1} rounds",
  " 上次检查：{v1}。": " Last checked: {v1}.",
  "，{v1} 台在线": ", {v1} online",
  "（参照项目：{v1}）": "(references: {v1})",
  "（附带 {v1} 张图片）": "({v1} images attached)",
  "{v1} 个文件": "{v1} files",
  "{v1}\n\n这个操作只处理这一个文件。": "{v1}\n\nThis only affects this file.",
  "{v1} · 点击管理工作区": "{v1} · click to manage workspaces",
  "这个会话已经不在本地了，可能已被删除或移入回收站":
    "This conversation is no longer on disk — it may have been deleted or moved to the trash",
  "打开会话失败：{v1}": "Could not open the conversation: {v1}",
  "{v1} {v2} 轮{v3}": "{v1} {v2} rounds{v3}",
  "{v1} 分钟前": "{v1} minutes ago",
  "{v1} 分钟后": "in {v1} minutes",
  "{v1} 个工具失败": "{v1} tools failed",
  "委派 {v1} 次 / {v2} 步": "delegated {v1}× / {v2} steps",
  "模型 {v1}s / 工具 {v2}s / 快照 {v3}s": "model {v1}s / tools {v2}s / checkpoints {v3}s",
  "{v1} 个会话": "{v1} sessions",
  "{v1} 个指定会话": "{v1} selected sessions",
  "{v1} 没有可撤销的内容。": "{v1} has nothing to undo.",
  "{v1} 天前": "{v1} days ago",
  "{v1} 条消息": "{v1} messages",
  "{v1} 项待发送": "{v1} pending",
  "{v1} 项已发送": "{v1} sent",
  "{v1} 项待发": "{v1} pending",
  "{v1} 项已发": "{v1} sent",
  "{v1} 项": "{v1} items",
  "{v1} 小时前": "{v1} hours ago",
  "{v1}:{v2} 后过期": "expires in {v1}:{v2}",
  "{v1}（留空保持不变）": "{v1} (leave empty to keep)",
  "{v1}{v2}": "{v1}{v2}",
  "## 我\n{v1}": "## Me\n{v1}",
  "> {v1} {v2}\n{v3}": "> {v1} {v2}\n{v3}",
  "> 调用 {v1} {v2}": "> Call {v1} {v2}",
  "安装更新失败：{v1}": "Install failed: {v1}",
  "把工作区画像 v{v1} 提升为全局候选？\n\nPilot 会把项目专属规则泛化成跨项目规则，生成一份全局草稿；它仍需独立评审和你的手动启用。":
    "Promote workspace profile v{v1} to a global candidate?\n\nPilot generalizes project-specific rules into cross-project rules and creates a global draft; it still needs an independent review and your manual enable.",
  "提炼所有工作区的通用规则": "Merge rules shared by all workspaces",
  "版本 v{v1} 已启用。": "Version v{v1} enabled.",
  "撤销后 {v1} 会被移到回退点的回收目录，而不是直接删除。继续？":
    "Undoing moves {v1} to the checkpoint recycle folder instead of deleting it. Continue?",
  "单次输出上限需要在 512 到 {v1} 之间。":
    "Max output tokens must be between 512 and {v1}.",
  "发现新版本 v{v1}，点击查看": "New version v{v1}; click to view",
  "发现新版本 v{v1}，点这里查看。": "New version v{v1}; click here to view it.",
  "复盘完成，新增 {v1} 条项目记忆。": "Review complete; {v1} new project memories.",
  "复现 {v1} 次": "Seen {v1}×",
  "复制失败：{v1}": "Copy failed: {v1}",
  "检查更新失败：{v1}": "Update check failed: {v1}",
  "简体中文": "Simplified Chinese",
  "解除 {v1} 的配对": "Unpair {v1}",
  "进度停在：{v1}{v2}": "Stopped at: {v1}{v2}",
  "每 {v1} 分钟": "Every {v1} minutes",
  "每天 {v1}": "Daily at {v1}",
  "评审通过（{v1} 分），版本 v{v2} 已自动启用。":
    "Review passed ({v1} points); version v{v2} auto-enabled.",
  "评审通过（非独立评审）": "Review passed (not independent)",
  "评审未通过": "Review failed",
  "外部模型": "External model",
  "本机同款模型": "Same local model",
  "它的理由": "Its reasoning",
  "这是第一个版本，没有旧版本可以对比。":
    "This is the first version, so there is nothing to compare it against.",
  "跑过几次": "Runs finished",
  "完成比例": "Completed",
  "撞步数上限": "Hit step cap",
  "每次命令报错": "Tool errors per run",
  "收尾前做过验证": "Verified before finishing",
  "你的评价（好评 / 差评）": "Your ratings (up / down)",
  "实测对比：现在用的 v{v1} 和这一版 v{v2}":
    "Measured comparison: v{v1} in use now vs v{v2}",
  "看什么": "What we measure",
  "v{v1}（现在）": "v{v1} (now)",
  "v{v1}（新版）": "v{v1} (new)",
  "新版还没真正跑过，所以现在无法比较强弱。启用后它会自动记录上面的数字，两个版本一放就能看出差别。":
    "The new version has not run yet, so there is nothing to compare. Once it runs, the numbers above fill in and the two versions can be set side by side.",
  "两边的跑次都还不到 {v1} 次，数字波动大，先别据此下结论。":
    "Neither side has reached {v1} finished runs, so the numbers are still noisy — don't read a winner into them yet.",
  "两版在这些指标上差别不明显，看不出谁更强。":
    "No clear difference on these measures, so neither version looks stronger.",
  "这次评审只有运行模型自己参与，属于自评。到 设置 → 模型资源 → 评估模型 里选择一个别的厂商的模型，再重新评审，就是三方独立评审。":
    "Only the model that made this change reviewed it, so this is self-review. Select a model from another vendor under Settings → Model resources → Evaluation models and review again to get an independent third-party review.",
  "未通过": "Failed",
  "尚未评审。启用前必须先通过评审（配好评审模型才是独立评审）；即使通过，也需要你手动启用。":
    "Not reviewed yet. It must pass a review before it can be enabled (only with reviewer models configured is that independent); even then you enable it manually.",
  "尚未评审。启用前必须先通过评审（配好评审模型才是独立评审），分数 ≥ 75 才会自动启用。":
    "Not reviewed yet. It must pass a review (independent only when reviewer models are configured) with a score of at least 75 before it auto-enables.",
  "查询余额": "Check balance",
  "查询中…": "Checking…",
  "余额：{v1}": "Balance: {v1}",
  "名称": "Name",
  "只在本机显示": "Shown only on this machine",
  "例如 通义千问": "for example Qwen",
  "OpenAI 兼容接口地址，也可填 Anthropic 协议地址（如 …/api/anthropic）":
    "OpenAI-compatible endpoint, or an Anthropic address such as …/api/anthropic",
  "仅保存在本机并加密": "Stored on this machine, encrypted",
  "密钥明文可见性": "Toggle key visibility",
  "显示密钥": "Show key",
  "隐藏密钥": "Hide key",
  "已保存的密钥不回显，重新填写时可核对":
    "A saved key is never shown again; re-enter it to check it",
  "评审未通过（{v1} 分）。\n\n{v2}": "Review failed ({v1} points).\n\n{v2}",
  "全局画像 v{v1} 已启用。": "Global profile v{v1} enabled.",
  "全局评审通过（{v1} 分）。\n\n全局规则影响所有工作区，不会自动启用；请确认后手动启用 v{v2}。":
    "Global review passed ({v1} points).\n\nGlobal rules affect every workspace and do not auto-enable; confirm to manually enable v{v2}.",
  "全局评审未通过（{v1} 分）。\n\n{v2}": "Global review failed ({v1} points).\n\n{v2}",
  "确定要回退到「{v1}」吗？\n\n{v2}。这不会撤销已经在工作区外发生的外部副作用。":
    "Roll back to “{v1}”?\n\n{v2}. This does not undo external side effects outside the workspace.",
  "沙箱可用：{v1}": "Sandbox available: {v1}",
  "删除定时任务「{v1}」？": "Delete scheduled task “{v1}”?",
  "删除候选版本 v{v1}？": "Delete candidate version v{v1}?",
  "删除会话「{v1}」": "Delete session “{v1}”",
  "删除会话「{v1}」？\n\n聊天记录会从本机删除，项目记忆和进化版本不受影响。":
    "Delete session “{v1}”?\n\nThe chat is removed from this machine; project memory and evolution versions stay.",
  "删除远程会话「{v1}」？\n\n聊天记录会从对方电脑上删除，本机不受影响。":
    "Delete remote session “{v1}”?\n\nThe chat is removed from that computer; this machine is unaffected.",
  "远程会话已删除。": "Remote session deleted.",
  "删除 {v1} 上的会话失败：{v2}": "Could not delete the session on {v1}: {v2}",
  "删除全局候选版本 v{v1}？": "Delete global candidate v{v1}?",
  "按对话内容估算的上下文用量 · {v1} 条消息":
    "Context estimated from this conversation · {v1} messages",
  "上下文 ≈ {v1}": "Context ≈ {v1}",
  "上下文已压缩：整理 {v1} 条旧工具输出，移除 {v2} 条早期消息（约 {v3} tokens）。":
    "Context compacted: {v1} old tool outputs reorganized, {v2} early messages removed (~{v3} tokens).",
  "上下文预算需要在 8,000 到 {v1} 之间。":
    "Context budget must be between 8,000 and {v1}.",
  "剩余 {v1}": "{v1} left",
  "搜索{v1}": "Search {v1}",
  "为 v{v1} 生成中文版本？\n\nPilot 会生成一份新的中文草稿，不会修改或停用当前版本；草稿仍需独立评审后才能启用。命令、路径、工具名和代码标识会保持原样。":
    "Generate a Chinese version of v{v1}?\n\nPilot creates a new Chinese draft without changing or disabling the current version; the draft still needs an independent review. Commands, paths, tool names and code identifiers stay as-is.",
  "温度 {v1}": "Temperature {v1}",
  "下次 {v1}": "Next {v1}",
  "下载更新失败：{v1}": "Download failed: {v1}",
  "移除 {v1} 的授权": "Remove authorization for {v1}",
  "移除工作区「{v1}」？\n\n会话、项目记忆和自我进化版本将一并从此设备删除，不会删除磁盘上的文件夹。":
    "Remove workspace “{v1}”?\n\nSessions, project memory and evolution versions are deleted from this device; the folder on disk is kept.",
  "已撤销 {v1}：{v2}。": "Undid {v1}: {v2}.",
  "（整文件覆盖：其他会话写的行可能已丢失，旧内容在回退点的回收目录里）":
    " (whole-file overwrite: lines another session wrote may be gone; the old content is in the checkpoint recycle folder)",
  "已发送 {v1} 项，{v2} 项失败。": "Sent {v1}; {v2} failed.",
  "已发送 {v1} 项待办。": "Sent {v1} todos.",
  "已回滚到版本 v{v1}。": "Rolled back to version v{v1}.",
  "已回滚到全局画像 v{v1}。": "Rolled back to global profile v{v1}.",
  "已生成候选版本 v{v1}，请进行独立评审。":
    "Candidate version v{v1} generated; please review it.",
  "已生成全局候选 v{v1}，请独立评审后手动启用。":
    "Global candidate v{v1} generated; review it, then enable manually.",
  "已生成全局候选 v{v1}。请先做独立评审，再手动启用。":
    "Global candidate v{v1} generated. Review it first, then enable manually.",
  "已生成全局草稿 v{v1}，请评审后手动启用。":
    "Global draft v{v1} generated; review it, then enable it manually.",
  "已生成全局草稿 v{v1}。它不会自动启用：请先做独立评审，再手动开启。":
    "Global draft v{v1} generated. It will not auto-enable: run an independent review first, then turn it on yourself.",
  "提炼报告": "Synthesis report",
  "条运行记录": " run records",
  "失败 {failures} 次 · 模型 {model} · {at}":
    "{failures} failures · model {model} · {at}",
  "本次因来源上限未分析：{list}": "Not analyzed because of the source cap: {list}",
  "保留的跨项目信号": "Cross-project signals kept",
  "未标注来源": "No source recorded",
  "这次没有找到足够证据支撑的跨项目信号。":
    "No cross-project signal had enough evidence behind it this time.",
  "剔除：只在单个项目成立": "Dropped: only held inside one project",
  "每条规则的来源": "Source of each rule",
  "证据缺口": "Evidence gaps",
  "反思：这份结论最可能错在哪里":
    "Reflection: where this conclusion is most likely to be wrong",
  "证据强度说明": "How strong the evidence is",
  "从所有工作区提炼通用规则？\n\nPilot 会分三步做：先逐个工作区读已启用的画像和真实运行记录（成败、步数、工具报错原文、改完有没有验证），再让模型反思哪些经验真的跨项目、哪些只是单个项目的噪音，最后才写出规则和一份可以核对的报告。\n\n产物仍然只是全局草稿：不会自动启用，仍需你手动开启。没有启用画像的工作区会自动跳过。这个动作会调用三次模型，通常需要一到两分钟。":
    "Merge the rules shared by all workspaces?\n\nPilot works in three steps: first it reads the enabled profile and the real run records of each workspace (outcomes, step counts, the exact tool errors, whether the change was verified afterwards), then it asks the model to reflect on which lessons really cross projects and which are noise from a single project, and only then does it write the rules plus a report you can check.\n\nThe result is still only a global draft: nothing is enabled automatically, you still have to turn it on yourself. Workspaces without an enabled profile are skipped. This calls the model three times and usually takes one to two minutes.",
  "已生成中文版本 v{v1}，请评审后再启用。":
    "Chinese version v{v1} generated; review it before enabling.",
  "已生成中文版本 v{v1}（草稿）。它不会自动启用。":
    "Chinese version v{v1} generated (draft). It will not auto-enable.",
  "已选择 {v1} 个项目": "{v1} projects selected",
  "已运行 {v1}": "Running for {v1}",
  "已运行 {v1} · 仍在执行": "Running for {v1} · still working",
  "任务执行中，仍在工作": "Task running, still working",
  "第 {v1} 步": "Step {v1}",
  "已验证交付": "Verified",
  "以风险自担方式启用 v{v1}？\n\n独立评审未通过或尚未通过时，强制启用可能让后续运行退化。你随时可以回滚。":
    "Enable v{v1} at your own risk?\n\nWith a failed or missing independent review, forcing it on may degrade later runs. You can roll back anytime.",
  "以风险自担方式启用全局画像 v{v1}？\n\n它会应用到所有工作区；评审未通过时可能让多个项目一起退化。你随时可以回滚。":
    "Enable global profile v{v1} at your own risk?\n\nIt applies to every workspace; a failed review may degrade several projects at once. You can roll back anytime.",
  "用会话最早的快照覆盖 {v1}？当前内容会被替换。":
    "Overwrite {v1} with the session's earliest snapshot? The current content is replaced.",
  "这个文件由终端命令改过，写账本里没有它的内容。撤销会用会话最早的快照整文件覆盖 {v1}，可能冲掉其他会话在这个文件里写的行。继续？":
    "A shell command changed this file and the write ledger has no record of it. Undoing overwrites {v1} with the session's earliest snapshot, which can wipe lines another session wrote. Continue?",
  "在「{v1}」新建任务": "New task in “{v1}”",
  "这些内容会在每次运行「{v1}」时注入系统提示，帮助 Pilot 记住你的偏好和踩过的坑。":
    "This is injected into the system prompt on every run in “{v1}” so Pilot remembers your preferences and past pitfalls.",
  "正在后台下载更新 {v1}%，不影响当前会话":
    "Downloading update in the background: {v1}% (does not interrupt this session)",
  "正在执行第 {v1} 步": "Running step {v1}",
  "只读探索：{v1}": "Read-only exploration: {v1}",
  "最多 {v1} 步": "Up to {v1} steps",
  "最后活动 {v1}": "Last active {v1}",
  "最近 {v1} 条提交": "Last {v1} commits",
  "常用指令": "Quick commands",
  "管理常用指令": "Manage quick commands",
  "这些指令显示在空会话的欢迎页，点一下就会把它们作为任务发给 Pilot。":
    "These commands appear on the empty-chat welcome screen; clicking one sends it to Pilot as a task.",
  "还没有常用指令。添加几条常用的任务，点一下就能开始。":
    "No quick commands yet. Add a few common tasks and start one with a click.",
  "还没有常用指令。添加一条，或恢复推荐指令。":
    "No quick commands yet. Add one, or restore the recommended set.",
  "例如：运行测试并修复所有失败项": "e.g. run the tests and fix every failure",
  "删除这条指令": "Delete this command",
  "添加一条": "Add one",
  "恢复推荐": "Restore recommended",
  "保存中…": "Saving…",
  "正在读取…": "Loading…",
  "{v1}/{v2}": "{v1}/{v2}",
  "源码级进化（实验室）": "Source-level evolution (lab)",
  "Pilot 可以在自己的源码工作区里修改代码、运行测试并构建实验版。实验版独立运行，不影响当前安装；工作区快照和旧构建目录都可以回退。":
    "Pilot can edit its own source workspace, run tests and build an experimental version. The experimental build runs independently and never touches the current install; workspace snapshots and older build folders remain available for rollback.",
  "需要 Node 22.12+ 与 pnpm": "Requires Node 22.12+ and pnpm",
  "打开自身源码工作区": "Open Pilot's source workspace",
  "修改源码": "Edit the source",
  "按 SELF.md 的说明修改代码，先给出计划。":
    "Follow SELF.md, and present a plan before changing code.",
  "测试与构建": "Test and build",
  "运行 node scripts/self-build.mjs；测试或构建失败就停下。":
    "Run node scripts/self-build.mjs; stop if tests or the build fail.",
  "运行实验版": "Run the experimental build",
  "实验版在独立目录运行；建议先退出当前版本，避免两个实例同时写本地数据。":
    "The experimental build runs from its own folder; quit the current version first so two instances do not write local data at the same time.",
  "回退": "Roll back",
  "旧实验版目录保留，随时切回。": "Older experimental folders are kept, so switching back is one launch.",
  "已准备好自身源码工作区，可以开始修改 Pilot。":
    "Pilot's source workspace is ready. You can start editing Pilot.",
  "已打开自身源码工作区。": "Pilot's source workspace is open.",
  "进化机制已更新到 v{v1}。": "The evolution mechanism was updated to v{v1}.",
  "当前进化机制无需调整。": "The evolution mechanism needs no adjustment.",
  "已回滚到进化机制 v{v1}。": "Rolled back the evolution mechanism to v{v1}.",
  "没有可回滚的进化机制版本。": "No earlier evolution-mechanism version to roll back to.",
  "已开启系统级自动进化。": "System-level auto-evolution is on.",
  "已关闭系统级自动进化。": "System-level auto-evolution is off.",
  "收集证据": "Gather evidence",
  "提出改进": "Propose changes",
  "应用或保留": "Apply or keep",
  "回归观察": "Regression watch",
  "本轮完成": "Cycle complete",
  "本轮未采用": "Cycle not applied",
  "本轮失败": "Cycle failed",
  "手动触发": "Manual",
  "自动触发": "Automatic",
  "流程自进化": "Flow self-evolution",
  "回归保护": "Regression guard",
  "评审 {v1} 分": "Review {v1} / 100",
  "让 Pilot 调整自己的进化流程？\n\n它会根据历史轮次提出新的节奏与阈值，交给独立模型评审，通过后自动启用。所有数值都有硬上限，你随时可以回滚。":
    "Let Pilot adjust its own evolution flow?\n\nIt proposes new cadence and thresholds from past cycles, submits them to an independent model review, and enables them on a pass. Every value has a hard bound, and you can roll back at any time.",
  "回滚到上一个进化机制版本？当前版本的节奏和阈值会退役，但不会被删除。":
    "Roll back to the previous evolution-mechanism version? The current cadence and thresholds retire, but are not deleted.",
  "系统级自动进化": "System-level auto-evolution",
  "不需要写代码。Pilot 自动收集近期任务、提出改进、交给独立模型评审；通过后自动启用，失败率明显上升时自动回滚。":
    "No coding required. Pilot gathers recent runs, proposes improvements and submits them to an independent model review; passing changes are enabled automatically, and a clear failure-rate regression rolls them back.",
  "自动运行已开启": "Auto-run on",
  "自动运行已关闭": "Auto-run off",
  "至少需要 {v1} 次运行记录": "At least {v1} completed runs are required",
  "立即运行一轮系统进化": "Run one system-evolution cycle now",
  "进化中…": "Evolving…",
  "立即进化": "Evolve now",
  "还没有运行过系统进化": "No system-evolution cycle has run yet",
  "完成至少 {v1} 次任务后，可以点“立即进化”，或开启自动运行让 Pilot 自己开始。":
    "After at least {v1} tasks, click “Evolve now”, or turn on auto-run and let Pilot start on its own.",
  "内置默认": "Built-in default",
  "进化机制": "Evolution mechanism",
  "每 {v1} 次运行 · 评审 ≥ {v2} 分 · 观察 {v3} 次":
    "Every {v1} runs · review ≥ {v2} · watch {v3} runs",
  "评审通过后自动启用": "Enable automatically after a passing review",
  "评审通过后手动启用": "Enable manually after a passing review",
  "证据窗口 {v1} 次": "Evidence window: {v1} runs",
  "失败率上升 {v1} 个百分点即回滚":
    "Roll back when the failure rate rises by {v1} points",
  "每 {v1} 轮自检一次流程": "Review the flow every {v1} cycles",
  "当前进化重点：{v1}": "Current evolution focus: {v1}",
  "流程评审": "Flow review",
  "查看本次流程调整理由": "View the rationale for this flow change",
  "让 Pilot 根据历史轮次调整自己的阈值与节奏":
    "Let Pilot tune its own thresholds and cadence from past cycles",
  "需要先打开工作区": "Open a workspace first",
  "调整中…": "Adjusting…",
  "改进进化机制": "Improve the evolution mechanism",
  "回滚进化机制": "Roll back the evolution mechanism",
  "阈值和节奏可以被进化，但独立评审、证据要求和回滚不会被关闭。":
    "Thresholds and cadence can evolve, but independent review, evidence requirements and rollback cannot be disabled.",
  "新增 {v1} · 修改 {v2} · 删除 {v3}":
    "{v1} added · {v2} modified · {v3} deleted",
  "已提交": "Submitted",
  "上传失败": "Upload failed",
  "上传文件到工作区，作为参照发送；也可以直接拖进来或粘贴":
    "Upload files into the workspace and send them as references, or just drag and paste them in",
  "当前会话没有工作区，无法上传文件":
    "This conversation has no workspace, so files cannot be uploaded.",
  "待发送": "Ready to send",
  "给这个个人版本起个名字": "Name this personal version",
  "我的版本 {v1}": "My version {v1}",
  "说明你希望这个版本改进什么（可留空）":
    "Describe what you wanted this version to improve (optional)",
  "已保存版本“{v1}”，共 {v2} 个文件改动；已关联最新实验版。":
    "Saved “{v1}” with {v2} changed files; linked to the newest experimental build.",
  "已保存版本“{v1}”，共 {v2} 个文件改动。让 Pilot 构建个人版后会关联新的实验版。":
    "Saved “{v1}” with {v2} changed files. Once Pilot builds the personal version, the new experimental build is linked.",
  "把源码恢复到这个版本？\n\n只回写该版本记录的 {v1} 个文件；之后新增的其他改动会保留。":
    "Restore the source to this version?\n\nOnly the {v1} files recorded in this version are written back; newer unrelated edits are kept.",
  "已恢复到“{v1}”。": "Restored “{v1}”.",
  "向官方说明这个改动的价值（会附在贡献包里）":
    "Explain to the maintainers why this change matters (attached to the contribution)",
  "把这个版本的源码改动、提交说明和进化摘要上传到官方？\n\n不会上传工作区文件、会话或 API Key。上传后仍由维护者决定是否采纳。":
    "Upload this version's source changes, submission note and evolution summary to the official project?\n\nWorkspace files, conversations and API keys are not uploaded. Maintainers still decide whether to accept it.",
  "已提交官方。贡献包编号：{v1}":
    "Submitted to the official project. Contribution ID: {v1}",
  "上传失败：{v1}\n\n贡献包已保存在：{v2}\n可以打开所在位置后手动发送。":
    "Upload failed: {v1}\n\nThe contribution is saved at: {v2}\nOpen its location and send it manually.",
  "未知错误": "Unknown error",
  "贡献包已生成：{v1}\n\n当前没有配置官方上传通道，可以打开所在位置后通过官方渠道发送。":
    "Contribution created: {v1}\n\nNo official upload channel is configured. Open its location and send it through the official channel.",
  "个人版本与官方贡献": "Personal versions and official contributions",
  "不会写代码也能拥有自己的 Pilot：用聊天告诉它你想改进什么，它会修改自身源码、跑测试并构建个人版。满意后保存版本；特别有价值的改动可以打包提交官方，采纳后会合并进正式发行版。":
    "You do not need to write code to own your Pilot: tell it in chat what to improve, and it edits its own source, runs tests and builds a personal version. Save versions you like; especially valuable changes can be packaged and submitted officially, then merged into a future release if accepted.",
  "把当前源码改动保存为一个可回退的个人版本":
    "Save the current source changes as a restorable personal version",
  "请先打开自身源码工作区": "Open Pilot's source workspace first",
  "保存当前版本": "Save current version",
  "正在读取个人版本…": "Loading personal versions…",
  "还没有个人源码工作区": "No personal source workspace yet",
  "先打开自身源码工作区。之后你在聊天里提出的改进，Pilot 会直接写进这份个人源码。":
    "Open Pilot's source workspace first. Improvements you request in chat are then written directly into this personal copy.",
  "个人分支 {v1}": "Personal fork {v1}",
  "官方基线 v{v1}": "Official baseline v{v1}",
  "闭环": "Closed loop",
  "未闭环": "Loop open",
  "已闭环": "Closed loop",
  "基线提交 {v1}": "Baseline commit {v1}",
  "基线未绑定提交": "baseline not pinned to a commit",
  "源码来源与进化闭环": "Source provenance and the evolution loop",
  "只读：这些设置只决定进化闭环拿哪份源码当官方基线，不会改动任何源码文件。":
    "Read-only: these settings only decide which source counts as the official baseline. No source file is modified.",
  "正在读取源码来源…": "Reading source provenance…",
  "内置源码（官方 git）": "Built-in source (official git)",
  "自定义源码目录": "Custom source directory",
  "安装版默认留空：不填时基线就是安装包内的源码快照；填仓库根地址后，内置源码会与这个仓库的提交比较。":
    "Leave it empty in an installed build: the baseline is then the source snapshot inside the installer. Once filled, the built-in source is compared against commits from that repository.",
  "官方仓库": "Official repositories",
  "Pilot 桌面端": "Pilot desktop",
  "主仓库：桌面端、中继与官网都在这里": "Main repository: desktop app, relay and website live here",
  "移动控制端": "Mobile controller",
  "手机控制电脑的 uni-app 端": "uni-app client that drives the computer from a phone",
  "中继器": "Relay",
  "自建中继，用来跨网络连接": "Self-hosted relay for connections across networks",
  "在浏览器打开 {v1}": "Open {v1} in the browser",
  "用作官方 git": "Use as official git",
  "已填入地址，点「保存并检查」后生效。":
    "Address filled in; it takes effect after Save and check.",
  "官方 git 地址": "Official git URL",
  "分支或标签": "Branch or tag",
  "仓库内路径": "Path inside the repository",
  "填源码在仓库里的相对目录，例如 pilot/pilot；留空表示仓库根就是客户端源码。":
    "Relative directory of this client inside the repository, for example pilot/pilot. Empty means the repository root is the client source.",
  "源码目录": "Source directory",
  "选择你自己的源码仓库（需含 .git）；个人版本会以该分支当前提交为基线。":
    "Pick your own checkout (it must contain .git); personal versions use that branch's current commit as the baseline.",
  "保存并检查": "Save and check",
  "重建基线": "Rebuild baseline",
  "同步官方基线": "Sync official baseline",
  "本机没有可用的 git": "git is not available on this machine",
  "基线类型": "Baseline kind",
  "基线提交": "Baseline commit",
  "提交时间": "Committed",
  "落后官方": "Behind official",
  "落后 {v1} 个提交": "{v1} commits behind",
  "上次核对": "Last checked",
  "提交说明": "Commit message",
  "官方基线": "Official baseline",
  "官方 git 提交": "official git commit",
  "自定义仓库提交": "custom repository commit",
  "安装包内置快照": "snapshot bundled with the installer",
  "git HEAD": "git HEAD",
  "未建立": "not established",
  "读取源码来源失败": "Could not read source provenance",
  "已保存，基线已按新设置重新解析。": "Saved; the baseline was re-resolved from the new settings.",
  "基线已按当前分支提交重建。": "Baseline rebuilt from the current branch commit.",
  "同步完成，基线已指向最新官方提交。": "Sync finished; the baseline now points at the newest official commit.",
  "官方上传通道已配置": "Official upload channel configured",
  "仅生成贡献包": "Contribution export only",
  "还没有保存过个人版本": "No personal versions saved yet",
  "先在聊天里让 Pilot 改进自己，然后回来点“保存当前版本”。版本会记录改了哪些文件，之后可以恢复。":
    "First ask Pilot in chat to improve itself, then come back and click “Save current version”. The version records which files changed and can be restored later.",
  "已构建": "Built",
  "待构建": "Not built yet",
  "实验版：{v1}": "Experimental build: {v1}",
  "恢复此版本": "Restore this version",
  "提交官方": "Submit officially",
  "提交前会检查密钥和危险路径；贡献包只包含这个版本记录的改动。":
    "Secrets and unsafe paths are checked before submission; the contribution only contains changes recorded in this version.",
  "另有 {v1} 个较早版本已保留在本地。":
    "{v1} older versions are also kept locally.",
  "贡献包": "Contributions",
  "打开位置": "Show location",
  "和 Pilot 聊源码改造": "Chat with Pilot about source changes",
  "打开内置源码并新建对话，用聊天告诉 Pilot 你想怎么改造自己":
    "Open the built-in source in a new chat and tell Pilot how you want to customize it",
  "我想改造自己的 Pilot。请先读 SELF.md，了解源码结构和构建方式，然后用简短的话说明可以定制哪些地方，并问我最想改什么。先不要改代码，等我确认。":
    "I want to customize my own Pilot. Read SELF.md first to understand the source layout and build process, then briefly explain what can be customized and ask what I want to change most. Do not modify code yet; wait for my confirmation.",
  "已准备好自身源码工作区，可以开始告诉 Pilot 你想改什么。":
    "Pilot's source workspace is ready. Tell Pilot what you want to change.",
  "已打开自身源码工作区，可以开始告诉 Pilot 你想改什么。":
    "Pilot's source workspace is open. Tell Pilot what you want to change.",
  "让 Pilot 构建": "Let Pilot build",
  "切换到聊天，让 Pilot 按 SELF.md 运行测试并构建个人版":
    "Switch to chat and ask Pilot to run tests and build your personal version following SELF.md",
  "请按 SELF.md 的流程构建我的个人版：先检查当前改动，特别确认官方更新和我的改动在跨文件调用上是否一致（例如某个方法、类型或参数被改后，所有调用方是否同步），然后运行 pnpm typecheck、pnpm test 和 node scripts/self-build.mjs；失败就修到通过，最后告诉我实验版目录和改了什么。":
    "Build my personal version following the process in SELF.md: review the current changes, and in particular check that official updates and my edits agree across files (for example, when a method, type or parameter changes, every caller must be updated), then run pnpm typecheck, pnpm test and node scripts/self-build.mjs; fix any failures until they pass, then tell me the experimental build directory and what changed.",
  "官方已升级到 v{v1}": "Official version upgraded to v{v1}",
  "你的个人版本基于 v{v1}，但升级前的官方基线没有保存。可以让 Pilot 对照新版官方源码手动迁移，个人改动不会丢失。":
    "Your personal version is based on v{v1}, but the pre-upgrade official baseline was not saved. Pilot can migrate your changes by comparing them with the new official source; nothing you changed is lost.",
  "你的个人版本基于 v{v1}。合并后会同时包含官方更新和你自己的改动；冲突会标出来交给 Pilot 处理。":
    "Your personal version is based on v{v1}. Merging keeps both the official updates and your own changes; conflicts are marked for Pilot to resolve.",
  "合并中…": "Merging…",
  "让 Pilot 迁移": "Let Pilot migrate",
  "合并官方更新": "Merge official update",
  "官方已经升级到 v{v1}，但找不到升级前保存的官方基线，无法自动合并。\n\n新版官方源码会复制到 .pilot-upgrade/official，然后让 Pilot 对照迁移，并保留你的改动。继续？":
    "The official version is now v{v1}, but the saved pre-upgrade baseline is missing, so an automatic merge is not possible.\n\nThe new official source will be copied to .pilot-upgrade/official, then Pilot will migrate your changes by comparing them. Continue?",
  "把官方 v{v1} 合并进你的个人源码：\n\n官方更新 {v2} 个文件，保留你的改动 {v3} 个，自动合并 {v4} 个，冲突 {v5} 个。\n\n合并前会自动备份当前个人源码。继续？":
    "Merge official v{v1} into your personal source:\n\n{v2} files updated officially, {v3} of your changes kept, {v4} merged automatically, {v5} conflicts.\n\nYour current personal source is backed up before merging. Continue?",
  "已合并官方 v{v1}：写入 {v2} 个文件，自动合并 {v3} 个，冲突 {v4} 个。\n\n合并前的个人源码备份在：{v5}":
    "Merged official v{v1}: {v2} files written, {v3} merged automatically, {v4} conflicts.\n\nThe pre-merge personal source backup is at: {v5}",
  "有 {v1} 个文件还留着冲突标记。现在让 Pilot 合并它们？":
    "{v1} files still contain conflict markers. Let Pilot resolve them now?",
  "官方已经升级到 v{v1}，但找不到升级前的官方基线，无法自动合并。新版官方源码已复制到 {v2}，我当前的个人源码在工作区根目录。请逐文件对比，把官方更新迁移进来，同时保留我的改动，并检查跨文件调用是否同步（例如方法、类型或参数变了，所有调用方都要一起改）。完成后运行 pnpm typecheck 和 pnpm test，全部通过后运行 node scripts/self-build.mjs 构建个人版。":
    "The official version is now v{v1}, but the pre-upgrade baseline is missing, so an automatic merge is not possible. The new official source has been copied to {v2}; my current personal source is at the workspace root. Compare the files, migrate the official updates in while keeping my changes, and check that calls agree across files (for example, when a method, type or parameter changes, every caller must be updated). Then run pnpm typecheck and pnpm test. Once everything passes, run node scripts/self-build.mjs to build my personal version.",
  "官方已经合并到 v{v1}，以下文件还留着冲突标记（<<<<<<< 我的版本 / >>>>>>> 官方 v{v1}）：\n{v2}\n\n请逐个解决冲突，既保留我的意图也吸收官方更新，并检查跨文件调用是否同步（例如方法、类型或参数变了，所有调用方都要一起改）。然后运行 pnpm typecheck 和 pnpm test，全部通过后运行 node scripts/self-build.mjs 构建个人版，并告诉我改了什么。":
    "Official v{v1} has been merged, but these files still contain conflict markers (<<<<<<< 我的版本 / >>>>>>> 官方 v{v1}):\n{v2}\n\nResolve each conflict, keeping my intent while taking the official updates, and check that calls agree across files (for example, when a method, type or parameter changes, every caller must be updated). Then run pnpm typecheck and pnpm test. Once everything passes, run node scripts/self-build.mjs to build my personal version and tell me what changed.",
  "我把官方 v{v1} 合并进了个人源码，但检查没有通过：\n\n{v2}\n\n请定位并修复。重点检查跨文件调用是否一致：官方可能改了方法、类型或参数，而我的改动仍按旧接口调用。修好后运行 pnpm typecheck、pnpm test 和 node scripts/self-build.mjs，最后说明改了什么。":
    "I merged official v{v1} into my personal source, but the checks did not pass:\n\n{v2}\n\nFind and fix the problem. Pay special attention to cross-file calls: the official update may have changed a method, type or parameter while my edits still call the old interface. Afterwards run pnpm typecheck, pnpm test and node scripts/self-build.mjs, and explain what changed.",
  "检查通过：typecheck 和测试都通过了。":
    "Checks passed: typecheck and tests both succeeded.",
  "检查未完成：{v1}\n\n{v2}": "Checks did not complete: {v1}\n\n{v2}",
  "让 Pilot 检查并修复合并结果？它会在聊天里读取 typecheck/测试输出，处理跨文件调用不一致，然后重新构建个人版。":
    "Let Pilot inspect and repair the merge? It will read the typecheck/test output in chat, fix cross-file call mismatches, then rebuild your personal version.",
  "撤销上次合并？\n\n会恢复合并前自动备份的文件；合并后你对这些文件的修改会丢失。源码回到旧基线，官方更新仍可再次合并。":
    "Roll back the last merge?\n\nFiles backed up before the merge are restored; edits you made to those files after merging are lost. The source returns to the old baseline and the official update can be merged again.",
  "已撤销合并，个人源码已恢复到合并前。":
    "Merge rolled back; your personal source is back to its pre-merge state.",
  "官方更新已合并，typecheck 和测试都通过。现在让 Pilot 重新构建个人版？":
    "The official update was merged and typecheck and tests passed. Let Pilot rebuild your personal version now?",
  "官方更新已合并，但检查没有通过，可能存在跨文件调用不一致。现在让 Pilot 修复？":
    "The official update was merged, but checks failed, which may indicate cross-file call mismatches. Let Pilot repair it now?",
  "官方更新已合并。{v1}\n\n接下来让 Pilot 安装依赖、运行测试并构建个人版。":
    "The official update was merged. {v1}\n\nNext, let Pilot install dependencies, run tests and build your personal version.",
  "现在让 Pilot 构建并验证个人版？":
    "Let Pilot build and verify your personal version now?",
  "合并结果未通过检查": "Merge result failed checks",
  "合并结果尚未验证（缺少依赖）": "Merge result not verified (dependencies missing)",
  "合并结果尚未验证": "Merge result not verified",
  "文本合并无法发现跨文件逻辑冲突，请运行检查或让 Pilot 审阅。":
    "A textual merge cannot detect cross-file logic conflicts. Run the checks or let Pilot review it.",
  "查看检查输出": "Show check output",
  "运行检查": "Run checks",
  "让 Pilot 修复": "Let Pilot repair",
  "撤销合并": "Roll back merge",
  "这个版本还没有构建和测试过。跨文件逻辑可能在合并或改动后不一致，确认现在提交？":
    "This version has not been built or tested. Cross-file logic may be inconsistent after a merge or edit. Submit anyway?",
  "工具": "Tools",
  "技能": "Skills",
  "选择技能": "Choose a skill",
  "没有匹配的技能": "No matching skills",
  "↑↓ 选择 · Enter 插入 · Esc 关闭": "↑↓ to choose · Enter to insert · Esc to close",
  "移除技能": "Remove skill",
  "使用技能 {v1}：先调用 use_skill 读完它，再按它的步骤处理下面的任务。":
    "Use skill {v1}: call use_skill to read it first, then follow its steps for the task below.",
  "技能：这里列出全局与这个工作区可复用的多步流程，点开可看全文或指定这次用哪一条":
    "Skills: reusable multi-step procedures from your global set and this workspace. Open one to read it in full, or pick it for this run.",
  "工作区技能": "Workspace skill",
  "全局技能": "Global skill",
  "全局技能目录": "Global skills folder",
  "打开全局技能目录：放进去的技能每个工作区都能用":
    "Open the global skills folder: skills placed here work in every workspace",
  "删除这条全局记忆？所有项目都不再使用它。":
    "Delete this global memory? No project will use it any more.",
  "只对当前工作区生效": "Applies to this workspace only",
  "写入项目记忆": "Write to project memory",
  "跟着你走，换任何项目都生效": "Follows you across every project",
  "写入全局记忆": "Write to global memory",
  "写入全局": "Write globally",
  "项目记忆只在本工作区生效；全局记忆跟着你走，换项目也不用重新交代，两层会一起注入，同一句内容以项目层为准。":
    "Project memory stays in this workspace; global memory follows you, so a new project needs no re-briefing. Both layers are injected together and the project layer wins for identical wording.",
  "Pilot 会在失败运行、工具报错、负反馈或长时间探查后自动复盘，也可以在上面的输入框里直接写入长期偏好——项目层只在本工作区生效，全局层跟着你走。":
    "Pilot reflects after failed runs, tool errors, negative feedback or long exploration, and you can write long-term preferences above: the project layer stays in this workspace, the global layer follows you.",
  "每次运行按类别配额注入最多 {v1} 条（{v2} 条真的被用过），单条超过 {v3} 字符会被截断，磁盘上限 {v4} 条。项目层与全局层会一起参与挑选，同内容项目层优先。":
    "Each run injects at most {v1} memories by category quota ({v2} actually used); entries over {v3} characters are truncated and the disk keeps {v4}. Project and global layers are ranked together, and the project layer wins on identical content.",
  "{v1} 字符": "{v1} characters",
  "{v1} 个附属文件": "{v1} attached files",
  "看这份技能的完整说明": "Read the full instructions for this skill",
  "看全文": "Read",
  "技能全文：{v1}": "Skill text: {v1}",
  "正在读取全文…": "Reading the full text…",
  "读不到这条技能的正文，请检查文件是否还在，然后点「刷新」重试。":
    "Could not read this skill's body. Check that the file still exists, then click Reload to try again.",
  "把这条技能带进输入框": "Put this skill into the composer",
  "用这条": "Use this one",
  "什么时候用": "When to use",
  "技能放在工作区的 .pilot/skills 里，因此先选一个工作区才能看到它们。":
    "Skills live in a workspace's .pilot/skills folder, so pick a workspace first to see them.",
  "选择一个工作区后，这里会列出它的全部技能。":
    "Once you pick a workspace, its skills are listed here.",
  "技能是可复用的多步流程：全局的在 ~/.pilot/skills（所有工作区共用一份），这个项目自己的在 {v1} 的 .pilot/skills。Pilot 会自己按需加载；你也可以点「用这条」指定这次用哪一条。":
    "Skills are reusable multi-step procedures: global ones live in ~/.pilot/skills (one copy for every workspace), project ones in .pilot/skills of {v1}. Pilot loads them on demand; you can also click \"Use this one\" to pick one for this run.",
  "条技能": "skills",
  "条带附属文件": "with attached files",
  "字符正文": "characters of instructions",
  "技能操作": "Skill actions",
  "全部技能": "All skills",
  "让 Pilot 把这套流程写成技能": "Have Pilot write this process as a skill",
  "新建技能": "New skill",
  "技能库": "Skill library",
  "官方内置技能包与在线技能库，可拉取到工作区":
    "The bundled official pack and the online library, both installable into the workspace",
  "到技能库里装一条": "Install one from the library",
  "正在读取技能库…": "Reading the skill library…",
  "技能库读取失败": "Could not read the skill library",
  "技能库里暂时没有可安装的技能": "No skills are available to install right now",
  "内置包缺失或在线库连不上时这里会是空的，原因写在上面每个来源后面。":
    "This is empty when the bundled pack is missing or the online library is unreachable; each source above says why.",
  "技能库只从可信来源安装：内置包随安装包分发，在线库只接受 https 且域名在可信名单里的索引；每条正文写入前都要通过 SHA-256 校验，校验不过就一个字节都不写。":
    "The library only installs from trusted sources: the bundled pack ships with the app, and the online library must be https on an allowlisted host. Every body is checked against its SHA-256 before a single byte is written.",
  "更新到 {v1}": "Update to {v1}",
  "覆盖安装": "Overwrite",
  "已安装 {v1}": "Installed {v1}",
  "安装到工作区": "Install to workspace",
  "v{v1}": "v{v1}",
  "已装 {v1}，可更新": "Installed {v1}, update available",
  "工作区已有同名技能": "Workspace has a skill with this name",
  "会覆盖工作区里你自己写的同名技能，点之前会再确认一次":
    "Overwrites the skill you wrote yourself under the same name; you will be asked once more",
  "从可信来源拉取并校验 SHA-256 后写入 .pilot/skills":
    "Fetches from a trusted source, verifies SHA-256, then writes into .pilot/skills",
  "sha256 {v1}…": "sha256 {v1}…",
  "可信来源": "Trusted source",
  "不在可信名单": "Not on the trust list",
  "{v1} 条": "{v1} skills",
  "用户级技能目录里已经有同名技能「{v1}」，它不是技能库安装的。覆盖会替换 ~/.pilot/skills/{v1}/SKILL.md，确认继续？":
    "Your user skill directory already has a skill named \"{v1}\" that was not installed from the library. Overwriting replaces ~/.pilot/skills/{v1}/SKILL.md. Continue?",
  "技能「{v1}」已更新到 v{v2}": "Skill \"{v1}\" updated to v{v2}",
  "技能「{v1}」已安装（所有工作区可用，v{v2}）":
    "Skill \"{v1}\" installed for all workspaces (v{v2})",
  "重新读取技能清单": "Reload the skill list",
  "正在读取技能清单…": "Reading skills…",
  "这个工作区还没有技能": "This workspace has no skills yet",
  "技能由 Pilot 写下来：把做过一遍的流程让它整理成技能，下次就能复用。":
    "Pilot writes skills down: once it has done a process, have it record the steps so you can reuse them next time.",
  "技能是文档，不是可执行代码：它不会越过审批、沙箱与凭据规则。改 .pilot/skills 里的文件后点刷新即可看到。":
    "A skill is documentation, not executable code: it never bypasses approval, sandbox or credential rules. Edit files under .pilot/skills and reload to see the change.",
  "请使用工作区技能「{v1}」。先调用 use_skill 读完它，再用简短的话说明它要求什么、你会按哪几步做，然后问我要处理的具体内容。先不要动文件，等我确认。":
    "Use the workspace skill \"{v1}\". Call use_skill to read it first, then briefly say what it asks for and which steps you will take, and ask me for the concrete task. Do not touch any files until I confirm.",
  "把我刚才让你做过的那套流程整理成一个工作区技能：用 create_skill 写到 .pilot/skills/<简短英文名>/SKILL.md，description 一句话说清它做什么，when_to_use 写清什么情况下该用，正文写成分步可执行的步骤，并把怎么验证成功一起写进去。如果一时想不起具体流程，先问我要整理哪一件。":
    "Turn the process I just had you run into a workspace skill: use create_skill to write .pilot/skills/<short-english-name>/SKILL.md. Describe in one line what it does, state clearly in when_to_use when to use it, write the body as step-by-step instructions, and include how to verify success. If you cannot tell which process I mean, ask me first.",
  "已经有同名技能：{v1}。覆盖它们的 SKILL.md 吗？（目录里的其它文件保持不动）":
    "Skills with these names already exist: {v1}. Overwrite their SKILL.md? (Other files in those folders stay untouched)",
  "已跳过 {v1} 条同名技能，没有覆盖": "Skipped {v1} skill(s) with the same name; nothing was overwritten",
  "导入 {v1} 条技能": "Imported {v1} skill(s)",
  "其中 {v1} 条做了兼容处理": "{v1} of them were adapted to Pilot's format",
  "跳过 {v1} 条": "Skipped {v1}",
  "已导出 {v1} 条技能到 {v2}（{v3}）": "Exported {v1} skill(s) to {v2} ({v3})",
  "有 {v1} 个文件没有导出（超过 5 MB 或读不了）":
    "{v1} file(s) were not exported (over 5 MB or unreadable)",
  "导入外部技能：支持 .md / .mdc / .txt / .zip 或整个技能目录，不是标准格式也能用（会自动补齐名字与描述）":
    "Import external skills: .md / .mdc / .txt / .zip or a whole skill folder. Non-standard files work too: name and description are filled in for you.",
  "导入中…": "Importing…",
  "导入技能": "Import skill",
  "导入到全局": "Import to global",
  "导入到全局技能目录：装一次，所有工作区都能用；插件与应用也是全局装一次即可":
    "Import into the global skills folder: install once and every workspace can use it. Plugins and apps are installed globally the same way.",
  "装到了全局技能目录，所有工作区可用":
    "Installed into the global skills folder, available in every workspace",
  "导出技能": "Export skills",
  "导入会在写盘前把外部技能翻译成 Pilot 认识的标准格式：名字不合规会改成目录名、缺描述会用正文第一段补上、别的工具才用的字段会忽略，改了什么都会在提示里说明。导出的 zip 是「每条一个目录 + SKILL.md」，别的 agent 也能直接用。":
    "Import rewrites an external skill into the format Pilot understands before anything is written: an invalid name becomes the folder name, a missing description is taken from the first paragraph, and fields only other tools use are ignored. Whatever changed is reported. The exported zip is one folder per skill plus SKILL.md, which other agents can read as is.",
  "已导出 {v1} 个应用到 {v2}（{v3} KB）": "Exported {v1} app(s) to {v2} ({v3} KB)",
  "有 {v1} 个条目没带上：{v2}": "{v1} item(s) were left out: {v2}",
  "已导入 {v1} 个应用（{v2}）": "Imported {v1} app(s): {v2}",
  "这个包里没有应用，{v1} 个插件请到「插件」页查看":
    "No apps in this pack; see the Plugins page for the {v1} plugin(s)",
  "{v1} 条没导进来：{v2}": "{v1} item(s) failed: {v2}",
  "只导出勾选的 {v1} 个应用（app.json 与页面代码）":
    "Export only the {v1} selected app(s): app.json and page code",
  "把全部应用打成一个 zip（带 pack.json 清单），另一台机器用「导入资源包」就能装。注意：业务数据在 ~/.pilot/plugins/.state，不随包带走。":
    "Pack every app into one zip (pack.json included) that another machine installs with Import pack. Note: business data lives in ~/.pilot/plugins/.state and is not packed.",
  "导出所选 {v1} 个": "Export {v1} selected",
  "导出全部": "Export all",
  "导出中…": "Exporting…",
  "选一个 zip 资源包（或应用目录）导入；同名冲突不自动覆盖":
    "Pick a zip pack (or an app folder) to import; same-name conflicts are never overwritten silently",
  "选一个 zip 资源包（或插件目录）导入；同名冲突不自动覆盖":
    "Pick a zip pack (or a plugin folder) to import; same-name conflicts are never overwritten silently",
  "导入资源包": "Import pack",
  "勾选「{v1}」用于导出": "Select 「{v1}」 for export",
  "勾选后「导出」只带这一个": "When checked, Export carries only this one",
  "勾选后「导出」只带这一条": "When checked, Export carries only this one",
  "把这条插件的目录与清单交给对话，让模型改代码或处理逻辑":
    "Hand this plugin's folder and manifest to the chat so the model can change its code or logic",
  "交给对话优化": "Improve in chat",
  "用 Pilot 改造": "Rebuild with Pilot",
  "在应用自己的目录里开一个新会话，用 Pilot 定制改造它的页面与业务":
    "Open a new chat inside the app's own folder so Pilot can customize its pages and logic",
  "这个应用的目录读不出来，先刷新应用列表":
    "This app's folder is unreadable; refresh the app list first",
  "已导出 {v1} 个插件到 {v2}（{v3} KB）": "Exported {v1} plugin(s) to {v2} ({v3} KB)",
  "已导入 {v1} 条资源（{v2}）": "Imported {v1} item(s): {v2}",
  "只导出勾选的 {v1} 个插件": "Export only the {v1} selected plugin(s)",
  "把全部插件打成一个 zip（带 pack.json 清单），另一台机器用「导入资源包」就能装":
    "Pack every plugin into one zip (pack.json included) that another machine installs with Import pack",
  "请帮我修改插件「{v1}」（id {v2}，目录 {v3}）。先读 plugin.json 与入口代码并说明它现在做什么、有哪些路由与权限，然后问我要改什么。先不要改文件，等我确认。":
    "Please change the plugin 「{v1}」 (id {v2}, folder {v3}). Read plugin.json and the entry code first, say what it does and which routes and permissions it declares, then ask what I want changed. Do not edit files yet; wait for my confirmation.",
  "只导出勾选的 {v1} 条技能": "Export only the {v1} selected skill(s)",
  "把全部技能导成一个 zip（每条一个目录、带上附属文件），可直接带到另一台机器或另一个 agent；勾选卡片则只导出勾选的":
    "Export every skill as one zip (one folder per skill, attached files included) that works on another machine or with another agent; tick cards to export only those",
  "导出所选 {v1} 条": "Export {v1} selected",
  "直接在面板里改描述、触发条件与正文":
    "Edit the description, trigger and body right here in the panel",
  "编辑技能「{v1}」": "Edit skill 「{v1}」",
  "手写一条技能": "Write a skill by hand",
  "保存后立即生效": "Takes effect as soon as you save",
  "直接写成 SKILL.md，不经对话": "Written straight to SKILL.md, no chat needed",
  "名字（目录名）": "Name (folder name)",
  "编辑时不能改名；换个名字等于另一条技能，请新建。":
    "The name is fixed while editing; a different name is a different skill, so create a new one.",
  "字母、数字、中文、- 和 _，它会成为 .pilot/skills/<名字>/ 目录。":
    "Letters, digits, Chinese, - and _; it becomes the .pilot/skills/<name>/ folder.",
  "范围": "Scope",
  "这个工作区": "This workspace",
  "全局（所有工作区可用）": "Global (every workspace)",
  "一句话描述": "One-line description",
  "例如：把本周提交整理成周报": "e.g. turn this week's commits into a weekly report",
  "什么时候用（可选）": "When to use (optional)",
  "例如：用户提到周报、本周进展、汇报": "e.g. the user mentions a weekly report or progress",
  "正文（Markdown 步骤）": "Body (Markdown steps)",
  "1. 先找出本周的提交…\n2. 按项目分组…\n3. 验证：周报里每个项目都有提交链接":
    "1. Collect this week's commits…\n2. Group them by project…\n3. Check: every project in the report links its commits",
  "{v1} 字符。写清步骤和「怎么算成功」，别写成一整篇散文。":
    "{v1} characters. Spell out the steps and what counts as success; don't write an essay.",
  "改为交给对话写": "Let the chat write it instead",
  "保存修改": "Save changes",
  "创建技能": "Create skill",
  "读不到技能「{v1}」的正文": "Could not read the body of skill 「{v1}」",
  "技能「{v1}」已保存": "Skill 「{v1}」 saved",
  "技能「{v1}」已创建（{v2}）": "Skill 「{v1}」 created ({v2})",
  "直接在这里写名字、描述与正文，保存即生效，不用开对话":
    "Write the name, description and body here; saving applies it at once, no chat needed",
  "手写一条": "Write one",
  "测试目标最多 20 个。": "You can list at most 20 test targets.",
  "测试目标必须是 http:// 或 https:// 地址，且不能包含用户名或密码：{v1}":
    "A test target must be an http:// or https:// URL without a username or password: {v1}",
  "测试环境与动态工具": "Test environment and generated tools",
  "Pilot 可以为自己编写工具，但只能访问 localhost 或下面登记的测试目标。测试验证码只用于你自己的测试环境：值保存在系统安全存储中，运行时通过环境变量注入，不写进代码或日志。Pilot 不会训练或绕过未授权的验证码。":
    "Pilot can write tools for itself, but they may only reach localhost or the test targets listed below. The test captcha is only for your own test environment: it is kept in the OS secure store and injected as an environment variable at run time, never written into code or logs. Pilot does not train on or bypass unauthorized captchas.",
  "授权测试目标": "Authorized test targets",
  "每行一个 http/https 地址，最多 20 个；localhost 始终允许":
    "One http/https URL per line, up to 20; localhost is always allowed",
  "测试验证码方式": "Test captcha mode",
  "fixture 注入固定测试码；header 额外给出建议的请求头名":
    "fixture injects a fixed test code; header also provides a suggested header name",
  "固定测试码（fixture）": "Fixed test code (fixture)",
  "测试请求头（header）": "Test header (header)",
  "测试验证码固定值": "Test captcha value",
  "已保存；留空保持原值": "Saved; leave blank to keep it",
  "只填写测试环境接受的固定值": "Only enter a fixed value your test environment accepts",
  "已停用": "Disabled",
  "需要重新登记": "Needs re-registration",
  "已批准": "Approved",
  "删除工具「{v1}」及其代码？这个操作不可撤销。":
    "Delete tool \"{v1}\" and its code? This cannot be undone.",
  "把「{v1}」复制到全局工具目录？之后每个工作区都能使用它。":
    "Copy \"{v1}\" into the global tool directory? Every workspace will be able to use it.",
  "能力扩展": "Capability extensions",
  "这些工具由 Pilot 在「{v1}」中自己编写：代码放在 .pilot/tools/<name>/，登记时必须先跑通自带测试。修改任何文件都会撤销批准，需要重新登记。":
    "Pilot writes these tools for \"{v1}\": the code lives in .pilot/tools/<name>/, and registration runs the bundled self-test first. Editing any file revokes approval until it is registered again.",
  "选择一个工作区后，可以查看 Pilot 为它编写和登记的工具。":
    "Select a workspace to see the tools Pilot wrote and registered for it.",
  "可用": "available",
  "工具按工作区隔离；全局工具需要从某个工作区提升后才能使用。":
    "Tools are scoped per workspace; global tools must be promoted from a workspace before other workspaces can use them.",
  "载入工具…": "Loading tools…",
  "还没有工具": "No tools yet",
  "当一个能力需要反复使用、而内置工具覆盖不了时，Pilot 会在 .pilot/tools/<name>/ 写一个工具，先自测再由你批准。":
    "When a capability is used repeatedly and built-in tools cannot cover it, Pilot writes one under .pilot/tools/<name>/, tests it, and waits for your approval.",
  "自测通过": "Self-test passed",
  "提升为全局": "Promote to global",
  "停用": "Disable",
  "成功 {v1} · 失败 {v2}": "Succeeded {v1} · failed {v2}",
  "上次运行 {v1}": "Last run {v1}",
  "尚未运行": "Never run",
  "超时 {v1}s": "Timeout {v1}s",
  "测试目标": "Test targets",
  "代码在登记后发生了变化或自测未通过。Pilot 不能运行它，需重新调用 register_tool 登记。":
    "The code changed after registration or its self-test did not pass. Pilot cannot run it until register_tool succeeds again.",
  "边界：工具只能访问 localhost 或「设置 → 测试目标」中登记的地址；运行时不会获得 API Key 等凭据。它们仍是可执行代码，请在批准前确认代码来源和用途。":
    "Boundary: tools may only reach localhost or addresses listed in Settings → test targets; they never receive the API key or other credentials. They are still executable code, so confirm their origin and purpose before approving.",
  "未配置 API Key，无法读取余额。": "No API key is configured, so the balance cannot be read.",
  "服务商拒绝了该 Key（401），余额无法读取。":
    "The provider rejected this key (401), so the balance cannot be read.",
  "该服务商或端点不支持余额查询。":
    "This provider or endpoint does not expose a balance API.",
  "网络错误：{v1}": "Network error: {v1}",
  "余额返回的格式无法识别。": "The balance response could not be parsed.",
  "余额查询失败：{v1}": "Balance request failed: {v1}",
  "余额与费用": "Balance & cost",
  "余额来自当前 API Key 所属账户；费用按本机记录的 token 用量估算，仅供参考。":
    "The balance belongs to the account behind the saved API key. Cost is estimated from the token usage Pilot recorded locally and is indicative only.",
  "可用余额": "Available balance",
  "赠送 {v1} · 充值 {v2}": "Granted {v1} · Topped up {v2}",
  "余额不足，服务商会拒绝新的请求。":
    "The balance is depleted; the provider will reject new requests.",
  "读取失败：{v1}": "Could not read it: {v1}",
  "尚未读取。": "Not read yet.",
  "更新于 {v1} · {v2}": "Updated {v1} · {v2}",
  "本机估算费用": "Estimated cost",
  "{v1} 次运行 · 输入 {v2} · 输出 {v3} tokens":
    "{v1} runs · {v2} input · {v3} output tokens",
  "其中缓存命中 {v1} tokens，按更低价计算。":
    "{v1} of those tokens hit the cache and are billed at the lower rate.",
  "{v1} 没有价格表，未计入估算。": "No price table for {v1}; excluded from the estimate.",
  "本机还没有运行记录。": "No runs recorded on this machine yet.",
  "未记录模型": "Model not recorded",
  "单价取自 DeepSeek 定价页（高峰价，非高峰按半价折算，更新于 {v1}）。当前模型":
    "Prices come from DeepSeek's pricing page (peak rate; off-peak is billed at half, table updated {v1}). Current model",
  "这个模型还没有收录单价，只统计 token 用量。当前模型":
    "No price is recorded for this model yet, so only token usage is tracked. Current model",
  "费用按 1 美元 ≈ {v1} 元折算成人民币显示。": "Shown in RMB at 1 USD ≈ {v1} CNY.",
  "配置 API Key 后才能读取余额。": "Add an API key to read the balance.",
  "已用日常说法说明 v{v1}。": "Explained v{v1} in plain language.",
  "技术细节（给想看原文的人）": "Technical details (for those who want the original)",
  "建议启用": "Recommend turning it on",
  "建议先别启用，继续观察": "Hold off turning it on for now",
  "这个版本没有改动任何规则，只是重新保存了一次，可以直接忽略。":
    "This version changed no rules, only how they were saved. You can ignore it.",
  "这次改了什么还没翻译成日常说法。点下面的按钮，Pilot 会用大白话说明：改了什么、你会感觉到什么变化、有什么风险、要不要启用。":
    "This change has not been described in plain language yet. Click the button below and Pilot will explain what changed, what you will notice, the risks, and whether to turn it on.",
  "正在解释…": "Explaining…",
  "用大白话解释这次改动": "Explain this change in plain language",
  "作用于这台电脑上的所有项目": "Applies to every project on this computer",
  "只作用于当前项目": "Applies to the current project only",
  "你会感觉到": "What you will notice",
  "风险 / 需要留意的": "Risks / things to watch",
  "为什么这么建议": "Why this recommendation",
  "由 {v1} 生成，可重新生成": "Generated by {v1}; can be regenerated",
  "自动生成的摘要": "Auto-generated summary",
  "正在重新解释…": "Re-explaining…",
  "重新解释": "Re-explain",
  "逐条对照：{v1} 处变化（{v2}）": "Line by line: {v1} changes ({v2})",
  "对比正在使用的 v{v}": "Compared with the active v{v}",
  "对比初始设置": "Compared with the initial settings",
  "设置变化": "Setting changes",
  "新增（{v1}）": "Added ({v1})",
  "改写（{v1}）": "Rewritten ({v1})",
  "删去（{v1}）": "Removed ({v1})",
  "保持不变（{v1}）": "Unchanged ({v1})",
  "这就是现在生效的规则": "These are the rules in effect right now",
  "检查认为这次改动还不该启用：{v1}。下面仍保留原本的说明，供你对照。":
    "The check says this change should not be enabled yet: {v1}. The original explanation is kept below for comparison.",
  "谁检查过": "Who checked it",
  "{v1} 个独立的模型各自看过一遍（{v2}），结论一致才会建议启用。":
    "{v1} separate model(s) looked at it independently ({v2}); enabling is only recommended when they agree.",
  "部分模型独立检查过（{v1}），但另一些与写这条规则的模型相同，结论可能相互影响。":
    "Some independent models checked it ({v1}), but others are the same model that wrote the rule, so the verdicts may not be independent.",
  "只有当前模型自己检查，没有第二个模型参与；在设置的评估模型里选择另一个模型后才会真正独立。":
    "Only the current model checked its own change; select another model under Evaluation models in Settings for a truly independent check.",
  "去配置评估模型": "Configure evaluation models",
  "没有通过": "Did not pass",
  "实测对比能力": "Measure both versions",
  "实测对比": "Measure",
  "还没有实测对比，先跑一次实测才能启用。": "Not measured yet — run the benchmark once before enabling.",
  "当前还不满足启用条件。": "This version does not meet the activation requirements yet.",
  "这个版本没有实测记录，先跑一次实测对比才能重新启用。": "This version has no benchmark record — measure it once before re-enabling.",
  "这个版本没有实测记录，启用前必须先和当前版本跑同一批基准任务。": "This version has no benchmark record — it must run the same benchmark tasks as the active version before it can be enabled.",
  "这组数据测的是另一个版本组合，当前生效版本已经变了；重新跑一次实测才有参考价值。":
    "These numbers describe a different pair of versions — the version in force has changed since. Measure again before trusting them.",
  "题库 v{v1}：最难的 {v2} 任务两侧全部通过，题库已经饱和——「无明显差异」只说明题不够难，不代表能力相同；下一版题库需要加难度。":
    "Task library v{v1}: every {v2} task passed on both sides, so the library is saturated. “No clear difference” only means the tasks are not hard enough — it does not mean the two versions are equally capable. The next revision has to raise the difficulty.",
  "题库 v{v1}：最难的 {v2} 任务通过率 {v3}%，仍有未解决的难度空间。":
    "Task library v{v1}: the hardest {v2} tasks pass {v3}% of the time, so there is still unsolved difficulty left in the library.",
  "实测对比需要一个可用的模型密钥，先在设置里配置。":
    "Measuring both versions needs a working model key. Configure one in Settings first.",
  "把同一批基准任务在当前版本和这个版本下各跑一遍，再用配置好的第三方评审模型匿名打分。只有实测更优的版本才允许启用，删除旧规则还需要评审逐条给出理由。":
    "Runs the same benchmark tasks under the current version and this one, then has the configured third-party reviewers score the transcripts blind. Only a version measured as better may be enabled, and every deleted old rule needs a reason from the reviewers.",
  "还不能启用": "Not ready to enable",
  "评审通过（{v1} 分），但还不能切换：\n{v2}":
    "Review passed ({v1}), but it cannot be switched yet:\n{v2}",
  "全局评审通过（{v1} 分），但还不能切换：\n{v2}":
    "Global review passed ({v1}), but it cannot be switched yet:\n{v2}",
  "相比{v1}：新增 {v2} 条 · 改写 {v3} 条 · 删去 {v4} 条":
    "Versus {v1}: {v2} added · {v3} rewritten · {v4} removed",
  "正在使用的 v{v}": "the version in use (v{v})",
  "初始设置": "the initial settings",
  " · 调整 {v1} 项设置": " · {v1} setting(s) adjusted",
  "评审理由：{v1}": "Reviewer reason: {v1}",
  "评审没有为这条删除给出可用理由，这一版不能启用。":
    "The reviewers gave no usable reason for this deletion, so this version cannot be enabled.",
  "删除旧规则必须由评审逐条说明理由，否则不能启用。":
    "Deleting an old rule requires a per-rule reason from the reviewers; otherwise it cannot be enabled.",
  "实测更优": "Measured better",
  "实测更差": "Measured worse",
  "实测无明显差异": "No measurable difference",
  "实测已失效": "Measurement voided",
  "旧实测已失效：{v1}；重新跑一次实测才能启用。":
    "The recorded measurement is void: {v1}. Run the benchmark again before enabling this version.",
  "旧实测已失效：{v1}；重新跑一次实测对比才能重新启用。":
    "The recorded measurement is void: {v1}. Run the benchmark again before re-enabling this version.",
  "这份数据没有记录是哪一版题库量的，无法和当前题库 v{v1} 比较；重新实测才有参考价值。":
    "This record does not say which task-library revision produced it, so it cannot be compared with the current library v{v1}. Measure again before trusting it.",
  "这份数据是在题库 v{v2} 上量的，当前题库已经是 v{v1}；两者不能直接比较，重新实测才有参考价值。":
    "This record was measured against task library v{v2}, while the current one is v{v1}; the two are not comparable. Measure again before trusting it.",
  "样本不足": "Not enough samples",
  "候选 {v1} 胜 / {v2} 负 / {v3} 平": "candidate: {v1} better / {v2} worse / {v3} tied",
  "尺子：题库 v{v1} 的 {v2}/{v3} 组任务真正分开了两个版本。":
    "Ruler: in task library v{v1}, {v2} of {v3} paired tasks really did separate the two versions.",
  "尺子：题库 v{v1} 的 {v2} 组任务里没有一组能分开两个版本——这是「题测不出来」，不是「两版一样」。":
    "Ruler: in task library v{v1}, none of the {v2} paired tasks could separate the two versions — that means the tasks cannot tell them apart, not that the versions are equal.",
  "下一轮换题库 v{v1}：新增 {v2}。":
    "Next comparison uses task library v{v1}, which adds {v2}.",
  "题库维持 v{v1}：{v2}": "Task library stays at v{v1}: {v2}",
  "本轮没有可升级的方向": "there is nothing to upgrade this run",
  "区分度：{v1} 组任务真正分开了两个版本，{v2} 组测不出差异（两侧都过、都没过或不稳定）。":
    "Separation: {v1} paired task(s) really told the two versions apart; {v2} showed no difference (both passed, both failed, or the result was flaky).",
  "区分度：本次没有任何一组任务能分开两个版本，结论是「这组题测不出来」，不是「两版能力相同」。":
    "Separation: no paired task told the two versions apart this run. The conclusion is “these tasks cannot measure the difference”, not “the two versions are equally capable”.",
  "任务通过率": "Tasks passed",
  "平均 token": "Avg tokens",
  "第三方评分": "Reviewer score",
  "匿名评分：{v1}": "Blind scores from: {v1}",
  "匿名评分消耗：输入 {v1} / 输出 {v2} / 缓存命中 {v3}，共 {v4} 次请求":
    "Blind grading cost: input {v1} / output {v2} / cache hits {v3}, {v4} requests",
  "这次评审消耗：输入 {v1} / 输出 {v2} / 缓存命中 {v3}，共 {v4} 次请求":
    "This review cost: input {v1} / output {v2} / cache hits {v3}, {v4} requests",
  "部分评审模型没有给出评分：{v1}": "Some reviewers returned no score: {v1}",
  "问题反馈": "Feedback",
  "反馈问题": "Report a problem",
  "提需求": "Request a feature",
  "提建议": "Suggest an improvement",
  "哪里报错、卡住或者和预期不一样": "Something errors, hangs or behaves differently than expected",
  "希望 Pilot 增加什么能力": "Something Pilot cannot do yet",
  "对已有功能的使用体验有想法": "An idea about how an existing feature works",
  "反馈使用中遇到的问题，也可以提需求或提建议。":
    "Report a problem you ran into, or ask for a feature or an improvement.",
  "反馈类型": "Feedback kind",
  "一句话概括": "One-line summary",
  "具体内容": "Details",
  "例如：手机端排队任务换个会话就消失了":
    "For example: queued tasks on the phone disappear when I switch sessions",
  "做了什么、看到什么、期望是什么。附上报错文字会更好定位。":
    "What you did, what you saw and what you expected. Pasting the error text helps pinpoint it.",
  "联系方式（可选）": "Contact (optional)",
  "邮箱或微信号，方便回复你": "Email or WeChat id so we can reply",
  "会附带以下环境信息：Pilot v{v1}，逐项可取消。":
    "These environment details are attached (Pilot v{v1}); uncheck any you want to leave out.",
  "系统与架构": "OS and architecture",
  "CPU 型号与核数": "CPU model and core count",
  "内存占用": "Memory usage",
  "工作区磁盘剩余": "Free space on the workspace volume",
  "Electron / Node / Chromium 版本": "Electron / Node / Chromium versions",
  "沙箱后端": "Sandbox backend",
  "不含主机名、用户名、网卡、IP 或设备序列号。":
    "No host name, user name, network adapter, IP or device serial number is included.",
  "打开反馈文件夹": "Open feedback folder",
  "复制反馈内容": "Copy feedback text",
  "提交反馈": "Send feedback",
  "提交中…": "Sending…",
  "已保存这条反馈": "Feedback saved",
  "反馈保存在本机 feedback 文件夹里，可以复制成文字发给开发者。":
    "It is stored in the local feedback folder; copy the text and send it to the developer.",
  "请选择反馈类型": "Choose the kind of feedback.",
  "请填写一句话概括": "Add a one-line summary.",
  "请填写具体内容": "Describe the details.",
  "概括请控制在 {v1} 个字符以内": "Keep the summary within {v1} characters",
  "内容请控制在 {v1} 个字符以内": "Keep the details within {v1} characters",
  "联系方式请控制在 {v1} 个字符以内": "Keep the contact within {v1} characters",
  "音频文件，可在应用内直接播放和拖动进度。":
    "Audio file: play and seek right here in the app.",

  // 文件预览：缩放与独立窗口
  "缩小（Ctrl + -）": "Zoom out (Ctrl + -)",
  "缩小": "Zoom out",
  "放大（Ctrl + =）": "Zoom in (Ctrl + =)",
  "放大": "Zoom in",
  "重置为 100%（Ctrl + 0）": "Reset to 100% (Ctrl + 0)",
  "在独立窗口打开，不影响正在执行的任务":
    "Open in its own window, leaving the running task alone",
  "新窗口": "New window",
  "已打开的文件": "Open files",
  "关闭这个文件": "Close this file",
  "重新读取文件": "Reload the file",
  "缺少远程主机参数，请从主界面重新打开。":
    "Missing the remote host parameter; reopen this from the main window.",
  "缺少文件参数，请从主界面重新打开。":
    "No file was given; open it again from the main window.",

  // 文件预览：PDF / Word / Excel / PowerPoint 解析
  "文档预览": "Document preview",
  "正在解析文档…": "Parsing the document…",
  "渲染中…": "Rendering…",
  "上一页": "Previous page",
  "下一页": "Next page",
  "备注": "Notes",
  "用系统应用打开": "Open with a system application",
  "没有拿到这个文件的读取地址。": "No readable address was obtained for this file.",
  "文件超过 64 MB，应用内预览会拖慢界面，请用系统应用打开。":
    "The file is over 64 MB: previewing it here would slow the interface down, so open it with a system application.",
  "这个文档有密码保护，无法在应用内打开。":
    "This document is password-protected and cannot be opened in the app.",
  "文件结构损坏，或者扩展名和真实格式对不上。":
    "The file structure is damaged, or the extension does not match the real format.",
  "PDF 文件不完整，或者不是标准的 PDF。":
    "The PDF is incomplete or is not a standard PDF.",
  "这个文件暂时无法在应用内渲染。": "This file cannot be rendered in the app right now.",
  "这个表格没有可预览的内容（可能是空的或被隐藏了）。":
    "This spreadsheet has nothing to preview (it may be empty or hidden).",
  "这个演示文稿里没有找到幻灯片。": "No slides were found in this presentation.",
  "这类文档还不支持应用内预览": "This kind of document cannot be previewed in the app yet",
  "可以在系统应用里打开查看（.doc / .xls / .ppt / .odt 等旧格式请用系统应用）。":
    "You can open it with a system application (legacy formats such as .doc / .xls / .ppt / .odt need one).",
  "用本机的 Word / Excel / PowerPoint 等软件打开":
    "Open with Word / Excel / PowerPoint or similar software on this machine",
  "本地软件打开": "Open locally",
  // 文件预览：交给本机办公软件排版（WPS → Office → LibreOffice）
  "正在用本机办公软件排版…": "Laying out with the local office application…",
  "第一次打开要等几秒，之后同一个文件会直接读缓存。":
    "The first open takes a few seconds; the same file then reads from cache.",
  "先看内置版式": "Show the built-in layout first",
  "由本机 {v1} 排版，与它自己打印出来的一致。":
    "Laid out by {v1} on this machine: the same pages it would print.",
  "这台电脑上没有找到 WPS、Office 或 LibreOffice。":
    "No WPS, Office or LibreOffice was found on this machine.",
  "装其中任意一个，文档就会按它自己的排版显示；现在用的是应用内置解析。":
    "Install any one of them and documents show in their own layout; the built-in parser is used for now.",
  "本机办公软件没能把这份文档转成 PDF。":
    "The office application on this machine could not turn this document into a PDF.",
  "现在用的是应用内置解析；要看真正的排版，可以用系统应用直接打开。":
    "The built-in parser is used for now; open it with a system application to see the real layout.",
  "文件太大，没有交给本机办公软件排版。":
    "This file is too large to hand to the office application.",
  "现在用的是应用内置解析；用系统应用打开可以保留完整排版。":
    "The built-in parser is used for now; opening it with a system application keeps the full layout.",
  "本机办公软件不可用，现在用的是应用内置解析。":
    "No office application is available; the built-in parser is used.",
  "表格较大，只显示前 {v1} 行 × {v2} 列（共 {v3} 行 × {v4} 列）。":
    "The table is large: showing the first {v1} rows × {v2} columns of {v3} rows × {v4} columns.",
  "大纲预览：文字与图片按阅读顺序排列，不含原版式":
    "Outline preview: text and images in reading order, without the original layout",
  "这一页没有可提取的文字或图片。": "This page has no text or images to extract.",
  "演示文稿页数较多，只显示前 200 页。":
    "The presentation has many slides; only the first 200 are shown.",

  // 产出质量闸门与通知中心
  "已记录（未超过基线）": "Recorded (did not beat the baseline)",
  "等待你授权": "Waiting for your authorization",
  "已批准，待打包": "Approved, not packaged yet",
  "打包中…": "Packaging…",
  "已打包发布": "Packaged",
  "打包失败": "Packaging failed",
  "通知与提醒": "Notifications and reminders",
  "{v1} 项待处理提醒": "{v1} item(s) waiting for you",
  "{v1} 项进化草稿待确认": "{v1} evolution draft(s) awaiting your confirmation",
  "{v1} 项进化草稿等待你确认，在设置里查看。":
    "{v1} evolution draft(s) need your confirmation; review them in Settings.",
  "打开设置里的进化草稿": "Open the evolution drafts in Settings",
  "{v1} 个工具调用等待审批": "{v1} tool call(s) awaiting approval",
  "{v1} 个工具调用等待你审批，请在会话里处理。": "{v1} tool call(s) are waiting for your approval; handle them in the session.",
  "{v1} 条未读": "{v1} unread",
  "没有未读通知：提醒会留在列表里": "Nothing unread; reminders stay in the list",
  "全部已读": "Mark all read",
  "还没有通知。会话中的提示、更新与后台任务提醒都会留在这里。": "No notifications yet. Tips from sessions, update notices and background-task reminders are kept here.",
  "看评估分数、裁决候选版本：超过基线才会生成候选":
    "See the score and rule on candidate builds; a candidate only appears once it beats the baseline",
  "还没有质量数据：先选择一个工作区，再让评估模型打分。": "No quality data yet: select a workspace, then let the judge model score it.",
  "后台任务": "Background task",
  "审批": "Approval",
  "更新": "Update",
  "更新中…": "Updating…",
  "已更新 {v1} 到当前版本，授权保持不变。": "Updated {v1} to the current version; its permissions are unchanged.",
  "产出质量": "Output quality",
  "现行版本 {v1} 分 · 指标集 v{v2}": "Current version {v1} · metric set v{v2}",
  "尚未建立基线：下一次评估将成为基线": "No baseline yet: the next evaluation becomes it",
  "立即评估": "Evaluate now",
  "重调指标": "Re-tune metrics",
  "还没有候选版本。点“立即评估”用配置的评估模型给当前产出打分。":
    "No candidates yet. Use Evaluate now to have the configured evaluation model score the current output.",
  "候选 #{v1}": "Candidate #{v1}",
  "批准后会更新质量基线；未配置打包目标，不会自动打包":
    "Approving updates the quality baseline; with no packaging target configured nothing is packaged.",
  "批准后更新基线，并用 {v1} 打包发布":
    "Approving updates the baseline and packages with {v1}",
  "批准（仅更新基线）": "Approve (baseline only)",
  "批准并打包发布": "Approve and package",
  "先在设置里选择打包目标": "Pick a packaging target in Settings first",
  "开始打包": "Start packaging",
  "评估记录": "Evaluation log",
  "评估模型评分 + 运行记录统计；权重随评估自动调优（指标集 v{v1}）":
    "Evaluation-model score plus run-record statistics; weights re-tune automatically (metric set v{v1})",
  "产出质量闸门": "Output quality gate",
  "验证页面时显示浏览器窗口": "Show the browser window during page verification",
  "关闭时，页面类验证用无窗口浏览器，不占用你的屏幕；打开后验证页面时会显示浏览器窗口，方便查看验证过程。真实运行的桌面应用窗口始终可见。":
    "Off: page verification runs in a headless browser without taking over your screen. On: a visible browser window opens during verification so you can watch it. A running desktop app window stays visible either way.",
  "让探索任务围绕可度量的产出质量展开：由你在下面配置的评估模型按可自动调优的指标给当前产出打分，分数高于现行基线时，顶栏三个点菜单里的产出质量项会亮角标，并发一条桌面通知。它不会自己上线：只有你在产出质量面板里批准某个候选版本后，才会用固定脚本打包。评估模型不可用时仍记录客观指标，只是缺少评审分。":
    "Turns exploration into work on measurable output quality: the evaluation model you configure below scores the current output against tunable metrics, and when the score beats the current baseline the Output quality item in the title-bar menu gets a badge and a desktop notification appears. Nothing ships on its own: packaging only runs with a fixed script after you approve a specific candidate in the Output quality panel. If the evaluation model is unavailable the objective metrics are still recorded, just without a review score.",
  "授权后执行的打包命令": "Packaging command run after authorization",
  "只提供白名单脚本，批准候选版本后原样运行、不接受附加参数。选“不自动打包”时，批准只更新质量基线。":
    "Only allowlisted scripts are offered; they run as-is with no extra arguments after you approve a candidate. With \"do not package\" selected, approving only updates the quality baseline.",
  "不自动打包（只更新基线）": "Do not package (baseline only)",
  "打包到目录（package:dir）": "Package to a directory (package:dir)",
  "指标重调频次": "Metric re-tune frequency",
  "每评估多少次重新计算一次指标权重（低分与无样本维度会被重新分配比重）。填 0 关闭自动调优，改为在产出质量面板里手动重调。":
    "How many evaluations pass before metric weights are recomputed (weak and unmeasured dimensions get re-weighted). Set 0 to turn automatic tuning off and re-tune by hand from the Output quality panel.",

  "插件": "Plugins",
  "应用": "Apps",
  "独立业务": "Standalone business",
  "随客户端发布的应用": "Apps bundled with the client",
  "应用：独立于客户端的一套业务，页面定义在 app.json 里，由手机端渲染":
    "Apps: run independently of this client, with pages defined in app.json and rendered on the phone",
  "把这个应用目录当作工作区打开，在它自己的会话里改页面与业务":
    "Open this app directory as a workspace and change its pages and business in its own session",
  "作为工作区打开": "Open as workspace",
  "应用承载一套独立业务，不是客户端的功能扩展。分两种：小程序由 app.json 描述页面，手机端和内置浏览器都能打开；网页应用自带 HTML，在浏览器或内置浏览器里打开。应用跟人走，装一次所有工作区都能用，位置固定为 {v1}。":
    "An app carries its own line of business and is not an extension of this client. There are two kinds: a mini app describes its pages in app.json and opens on the phone and in the built-in browser; a web app ships its own HTML and opens in the browser or the built-in browser. An app follows the person, so once installed every workspace can use it; it always lives at {v1}.",
  "小程序": "Mini app",
  "网页应用": "Web app",
  "类型": "Type",
  "小程序（手机端与内置浏览器都能打开）": "Mini app (phone and built-in browser)",
  "网页应用（浏览器或内置浏览器打开）": "Web app (browser or built-in browser)",
  "在内置浏览器里打开": "Open in the built-in browser",
  "在系统浏览器里打开": "Open in the system browser",
  "浏览器打开": "Open in browser",
  "已在内置浏览器里打开 {v1}。": "Opened {v1} in the built-in browser.",
  "已在浏览器里打开 {v1}。": "Opened {v1} in your browser.",
  "打开应用目录": "Open the app folder",
  "导入应用目录": "Import an app folder",
  "选择应用目录（里面有 app.json 和 plugin.json）":
    "Pick an app folder (it must contain app.json and plugin.json)",
  "已导入应用 {v1}，启用后可在手机端打开。":
    "Imported app {v1}; enable it to open it on the phone.",
  "{v1} 里没有 app.json，它被当作插件装到了插件页。应用必须自带 app.json 页面描述。":
    "{v1} has no app.json, so it was installed as a plugin and appears on the Plugins page. An app must ship its own app.json page description.",
  "重新读取应用目录": "Re-read the app folder",
  "已安装应用 {v1}，启用后可在手机端打开。":
    "Installed app {v1}; enable it to open it on the phone.",
  "应用随客户端发布，装了就能用；它和插件不一样，启用一次就是全局的——换哪个工作区、手机端，看到的都是同一份。":
    "An app ships with the client and is ready once installed. Unlike a plugin, enabling it is global: every workspace and the phone see the same app.",
  "读取应用…": "Reading apps…",
  "新建一个应用": "Create an app",
  "已更新「{v1}」的 logo。": "Updated the logo for “{v1}”.",
  "已用所选图片作为「{v1}」的 logo。": "The chosen image is now the logo for “{v1}”.",
  "设置应用 logo": "Set app logo",
  "设 logo": "Set logo",
  "未设 logo": "No logo yet",
  "logo": "Logo",
  "应用建好了，但 logo 没设上：{v1}": "The app was created, but its logo was not saved: {v1}",
  "设置 logo": "Set logo",
  "手机端列表、内置浏览器和这里的卡片共用同一个 logo。现在：":
    "The phone list, the built-in browser and the card here all share one logo. Current: ",
  "默认（名字首字）": "Default (first character of the name)",
  "字体 logo 填 1-4 个字（emoji 也行），图片 logo 选一张 png / jpg / svg / webp，不超过 64 KB。":
    "A text logo takes 1-4 characters (emoji works); an image logo takes one png / jpg / svg / webp under 64 KB.",
  "字体 logo": "Text logo",
  "选图片…": "Choose image…",
  "恢复默认": "Reset to default",
  "生成一个应用骨架：自己的账本 + 页面。小程序得到 app.json，手机端与内置浏览器都按它渲染；网页应用多一个 web/index.html。目录固定为 ~/.pilot/apps/<id>/（跟人走，所有工作区共用），生成后在这里启用就能预览。":
    "Scaffolds an app with its own ledger and pages. A mini app gets an app.json that both the phone and the built-in browser render; a web app also gets web/index.html. It always lands in ~/.pilot/apps/<id>/ (shared by every workspace); enable it here and preview it right away.",
  "应用 id": "App id",
  "我的记录本": "My records",
  "一句话说明这个应用解决什么问题": "One line on what this app handles",
  "生成应用": "Create app",
  "打开生成目录": "Open the created folder",
  "已生成应用「{v1}」并启用，点「打开」就能在内置浏览器里预览。目录 {v2}。":
    "Created and enabled the app “{v1}”. Press Open to preview it in the built-in browser. Folder: {v2}.",
  "还没有安装应用": "No app installed yet",
  "安装上面的内置应用，或把别人给你的一整个应用目录放进 ~/.pilot/apps/。":
    "Install one of the bundled apps above, or drop a whole app folder someone gave you into ~/.pilot/apps/.",
  "缺 app.json": "app.json missing",
  "{v1} 个动作": "{v1} actions",
  "页面动作": "Page actions",
  "删除应用": "Delete app",
  "删除应用「{v1}」及其数据目录？这个操作不可撤销。":
    "Delete app \"{v1}\" together with its data folder? This cannot be undone.",
  "未授予": "Not granted",
  "手机端只读这里的应用：未启用的应用不会出现在手机的「应用」页，页面数据也只走加密通道。":
    "The phone only reads the apps listed here: a disabled one never shows up on the phone, and page data only travels over the encrypted channel.",
  "要给客户端加工具或路由，请到「插件」页；应用只负责业务页面与它自己的数据。":
    "To add tools or routes to the client, use the Plugins page; an app only owns its business pages and its own data.",
  "插件视图": "Plugin views",
  "插件市场与插件助手": "Plugin market and assistant",
  "市场": "Market",
  "已安装": "Installed",
  "插件助手": "Assistant",
  "重新读取插件目录": "Re-read the plugin folder",
  "个已安装": "installed",
  "个已启用": "enabled",
  "个信任密钥": "trusted keys",
  "权限": "Permissions",
  "无": "None",
  "来源": "Source",
  "入口": "Entry",
  "路由": "Routes",
  "安装": "Install",
  "安装中…": "Installing…",
  "用这个模板自己改": "Start from this template",
  "签名策略": "Signature policy",
  "打开插件目录": "Open plugin folder",
  "读取插件…": "Loading plugins…",
  "还没有安装插件": "No plugins installed yet",
  "签名密钥": "Signing key",
  "身份提供者": "Session provider",
  "重新签名": "Re-sign",
  "信任的签名密钥": "Trusted signing keys",
  "签名了 {v1}": "Signs {v1}",
  "当前没有插件使用它": "No plugin uses it yet",
  "智能体工具": "Agent tools",
  "触发器": "Triggers",
  "每轮结束后": "After every run",
  "新建会话时": "When a session is created",
  "还有 {v1} 个必填项没填": "{v1} required fields are still empty",
  "填写后对下一次调用生效": "Takes effect on the next call",
  "已保存，留空则不改": "Saved · leave empty to keep it",
  "已保存 {v1} 的设置": "Saved settings for {v1}",
  "移出信任": "Revoke trust",
  "公钥（PEM）": "Public key (PEM)",
  "备注名": "Label",
  "例如：供应商甲 2026": "e.g. Acme vendor 2026",
  "信任这个公钥": "Trust this key",
  "选目录": "Pick a folder",
  "选模板并命名": "Pick a template",
  "签名与导入": "Sign and import",
  "创建目录": "Target folder",
  "插件会写在这个目录里": "The plugin is written here",
  "选择目录": "Choose folder",
  "插件 id": "Plugin id",
  "显示名称": "Display name",
  "我的业务插件": "My business plugin",
  "模板": "Template",
  "插件模板": "Plugin template",
  "生成后签名": "Sign after generating",
  "说明": "Description",
  "是": "Yes",
  "否": "No",
  "生成中…": "Generating…",
  "生成插件": "Generate plugin",
  "已生成": "Generated",
  "目录": "Folder",
  "未签名": "Unsigned",
  "签名可信": "Signature trusted",
  "来源未知": "Unknown signer",
  "签名后改过": "Changed after signing",
  "签名文件损坏": "Signature file unreadable",
  "公钥": "Public key",
  "分发给客户时贴这个": "Share this with your customers",
  "导入插件库": "Import into plugin library",
  "未启用": "Disabled",
  "这些目录没能通过清单校验": "These folders failed manifest validation",
  "插件代码写到你自己选的文件夹，必须是空目录或还不存在。":
    "The plugin is written into a folder you choose; it must be empty or not exist yet.",
  "生成 plugin.json、入口文件、README 和 .gitignore。":
    "Generates plugin.json, the entry file, README and .gitignore.",
  "可选地生成自己的密钥并签名，然后一键导入插件库。":
    "Optionally mint your own key and sign, then import into the plugin library in one click.",
  "例如：D:\\work\\my-plugin": "e.g. D:\\work\\my-plugin",
  "在 .keys/ 里生成 ed25519 密钥对并写入 plugin.sig":
    "Create an ed25519 key pair in .keys/ and write plugin.sig",
  "一句话说明这个插件解决什么问题": "One line on what this plugin solves",
  "不会改动已有文件：目录非空时会直接报错。":
    "Existing files are never touched: a non-empty folder is rejected.",
  "off：只记录，不提示": "off: record only, no warning",
  "warn：未签名给警告（默认）": "warn: flag unsigned plugins (default)",
  "required：拒绝未信任的插件": "required: refuse untrusted plugins",
  "选择插件创建目录": "Choose the plugin folder",
  "已在 {v1} 生成插件「{v2}」，共 {v3} 个文件。":
    "Created “{v2}” in {v1} with {v3} files.",
  "已安装并启用授权流程。回到「已安装」标签勾选启用。":
    "Installed and enabled for the permission flow. Open the Installed tab and tick it on.",
  "已安装 {v1}，并用本机密钥签名、加入信任库。":
    "Installed {v1}, signed it with this machine's key and trusted that key.",
  "已用本机密钥签名，并把公钥加入信任库。":
    "Signed with this machine's key and added the public key to the trust store.",
  "删除插件「{v1}」及其目录？这个操作不可撤销。":
    "Delete plugin “{v1}” and its folder? This cannot be undone.",
  "已删除 {v1}。": "Removed {v1}.",
  "已把该公钥加入信任库。": "Public key added to the trust store.",
  "已移出信任库；用它签名的插件会回到「来源未知」。":
    "Removed from the trust store; plugins it signed are unknown signers again.",
  "和 Pilot 对话做插件": "Build a plugin by talking to Pilot",
  "说清插件处理哪些路由、需要什么权限、数据存在哪里；Pilot 给出清单和入口代码，校验通过后你点确认才会写入插件库。":
    "Describe which routes it serves, what permissions it needs and where the data lives. Pilot drafts the manifest and entry code; nothing is written to the plugin library until you confirm.",
  "试试这样说：": "Try one of these:",
  "给我一个按条码查商品档案的插件，只读，权限 products:read。":
    "Give me a read-only plugin that looks up a product by barcode, with products:read.",
  "做一个把订单同步到外部系统的插件，需要 orders:write 权限，带一个 /sync 路由。":
    "Build a plugin that syncs orders to an external system; it needs orders:write and a /sync route.",
  "写一个内部公告插件，提供 /list 路由，未登录也能读。":
    "Write an internal notice plugin with a /list route that anyone can read.",
  "你": "You",
  "Pilot": "Pilot",
  "正在写清单和入口代码…": "Writing the manifest and entry code…",
  "描述你想要的插件，例如：按条码查商品档案，只读，带一个查询路由。":
    "Describe the plugin you want, e.g. look up products by barcode, read-only, one query route.",
  "清空对话": "Clear conversation",
  "Enter 发送，Shift + Enter 换行": "Enter sends, Shift + Enter adds a line",
  "或者从模板手工搭一个": "Or scaffold one by hand from a template",
  "模板脚手架：先选目录、再选模板命名，适合想自己完全掌控代码的场景。":
    "Template scaffold: pick a folder, pick a template and name it. Use it when you want to write every line yourself.",
  "第 {v1} 轮修正后通过校验": "Passed validation after {v1} rounds",
  "一次通过校验": "Passed validation first try",
  "公开": "Public",
  "需要登录": "Sign-in required",
  "写入后立即启用": "Enable right after writing",
  "用本机密钥签名": "Sign with this machine's key",
  "签名策略是 required，写入时必须签名。":
    "The signature policy is required, so writing always signs.",
  "写入插件库": "Write to plugin library",
  "把需求填回输入框": "Put the request back in the box",
  "收起代码": "Hide code",
  "查看清单与代码": "Show manifest and code",
  "插件草稿已生成，见下面的卡片。": "Draft ready — see the card below.",
  "已写入插件「{v1}」，共 {v2} 个文件；{v3}":
    "Wrote plugin “{v1}” ({v2} files); {v3}",
  "已启用，可以直接调用它声明的路由。": "it is enabled and its routes are callable.",
  "尚未启用，到「已安装」标签勾选启用。":
    "it is not enabled yet — enable it on the Installed tab.",
  "插件装在用户主目录的 {v1} 下，所有工作区共用一份；打开这个页面仍需要一个工作区。":
    "Plugins live in {v1} under your home folder and every workspace shares them; opening this page still needs a workspace.",
  "选择一个工作区后，这里会显示可安装的插件市场、已安装插件和插件助手。":
    "Pick a workspace to see the market, your installed plugins and the plugin assistant.",
  "插件独立进程运行，能访问 HTTP 路由、声明权限并参与登录。安装位置固定为 {v1}，所有工作区共用一份；插件助手可以把你自己的插件写到任意一个你选的目录，再导入这里。":
    "Plugins run in their own process: they serve HTTP routes, declare permissions and can provide sign-in. Installation always lands in {v1}, shared by every workspace; the assistant can write your own plugin to any folder you choose, then import it here.",
  "市场列表内置在应用里，不需要联网；安装时用本机密钥签名并加入信任库，所以你随时能核对文件有没有被改。":
    "The market list ships with the app, so no network is needed. Installing signs the plugin with this machine's key and trusts it, so you can always tell whether the files changed.",
  "从「市场」装一个，或用「插件助手」把自己的插件生成到某个目录后导入。":
    "Install one from the Market tab, or generate your own into a folder with the Assistant and import it.",
  "还没有信任任何密钥。未签名的插件在本机可以运行，但状态会显示为「未签名」。":
    "No keys trusted yet. Unsigned plugins still run locally, but their badge reads “Unsigned”.",
  "可直接使用的内置插件": "Ready-to-use bundled plugins",
  "一键安装": "Install",
  "已安装内置插件 {v1}，到「已安装」里勾选启用就能用。":
    "Installed bundled plugin “{v1}” — enable it on the Installed tab to start using it.",
  "{v1} 但还差 {v2} 项本机依赖：{v3}":
    "{v1} But {v2} local requirement(s) are still missing: {v3}",
  "内置插件随应用发布，装了就能用：安装后可用本机密钥签名、加入信任库，不需要联网也不需要自己写代码。":
    "Bundled plugins ship with the app and work out of the box: installing signs them with this workspace's key and trusts it — no network, no code to write.",
  "下面的市场模板是脚手架：装的是一个能跑的空壳，适合改成自己的业务插件。":
    "The market templates below are scaffolds: you get a runnable empty shell to turn into your own business plugin.",
  "智能体可调用": "Agent-callable",
  "可在插件页配置": "Configurable here",
  "{v1} 个工具": "{v1} tools",
  "{v1} 项设置": "{v1} settings",
  "插件在独立子进程里运行，只通过逐行 JSON-RPC 与宿主通信；启用时你会看到它声明的全部权限。签名只能证明文件没被改过，不是沙箱。":
    "Plugins run in a separate child process and talk to the host over line-delimited JSON-RPC; enabling one shows every permission it declares. A signature proves the files were not changed, it is not a sandbox.",
  "工程健康": "Engineering health",
  "模块自检": "Module self-check",
  "内视": "Introspection",
  "内视 Pilot 自身功能模块": "Inspect Pilot's own modules",
  "自身功能模块": "Its own modules",
  "读的是运行中的服务实例：模型接入、审批规则、沙箱、自写工具、MCP、插件、存储、任务、反馈与更新。不读工作区代码，也不需要你指定路径。":
    "Reads live service instances: model access, approval rules, sandbox, generated tools, MCP, plugins, storage, schedules, feedback and updates. It does not read workspace code and needs no path from you.",
  "重新内视": "Run again",
  "复制全文": "Copy report",
  "正在取样…": "Sampling…",
  "导出诊断包": "Export diagnostics bundle",
  "收内视报告、最近日志与环境快照，路径已打码，可自行发给他人排查":
    "Collects the introspection report, recent logs and an environment snapshot. Paths are redacted, so you can pass the file on for help.",
  "已导出 {v1} 个文件 · {v2} 条日志 · {v3}":
    "Exported {v1} files · {v2} log lines · {v3}",
  "正常": "Normal",
  "注意": "Watch",
  "异常": "Broken",
  "模型与策略": "Model & policy",
  "执行": "Execution",
  "扩展": "Extensions",
  "数据与同步": "Data & sync",
  "用时 {v1} ms": "{v1} ms",
  "复制失败，请手动选择文本": "Copy failed — select the text manually",
  "还没有内视结果": "No introspection result yet",
  "自检只读扫描 Pilot 内置源码里你勾选的模块，用固定规则列出风险点和优化建议。勾选后默认只生成改造提案，不改任何文件；只有勾选「自改」才会开启一个普通会话去改，写入仍受沙箱与审批约束。":
    "The check only reads Pilot's own built-in source and lists risks and suggestions for the modules you pick with fixed rules. A selection produces a change proposal only; no file is touched. A session that edits the source starts only when you tick “self-modify”, and its writes stay under the sandbox and approval policy.",
  "重新读取内置源码目录": "Reread the built-in source folder",
  "健康分": "Health",
  "风险点": "Risks",
  "已扫描文件": "Files scanned",
  "自检模块": "Modules",
  "勾选要参与的模块；不勾选时默认自检全部。":
    "Pick the modules to include; when none are picked every module is checked.",
  "共 {v1} 个模块，已选 {v2} 个。": "{v1} modules, {v2} selected.",
  "全选": "Select all",
  "清空": "Clear",
  "重新扫描": "Rescan",
  "立即自检": "Run check now",
  "自检中…": "Checking…",
  "内置源码里没有发现可自检的模块。": "No checkable modules were found in the built-in source.",
  "{v1} 个文件 · {v2} 个源文件": "{v1} files · {v2} source files",
  "{v1} 个测试": "{v1} tests",
  "定期自检": "Scheduled check",
  "已开启 · 下次 {v1}": "On · next {v1}",
  "关闭时只在手动点击时扫描。开启后按间隔在后台用同一套规则扫描已选模块。":
    "When off, scanning only happens when you click. When on, the selected modules are checked in the background on the interval with the same rules.",
  "自检间隔": "Check interval",
  "关闭定期自检": "Turn off scheduled check",
  "开启定期自检": "Turn on scheduled check",
  "上次自检：{v1}": "Last check: {v1}",
  "扫描 {v1} 个文件 / {v2} 行": "{v1} files / {v2} lines scanned",
  "触发方式：{v1}": "Trigger: {v1}",
  "定期": "scheduled",
  "风险点与建议": "Risks and suggestions",
  "高 {v1} · 中 {v2} · 低 {v3}。勾选条目后可直接生成提案，或勾选「自改」后执行。":
    "High {v1} · medium {v2} · low {v3}. Tick items to create a proposal, or tick “self-modify” to apply it.",
  "还没有自检报告。点「立即自检」生成第一份。":
    "No report yet. Click “Run check now” to create the first one.",
  "全选可优化项": "Select all fixable",
  "允许直接修改 Pilot 自己的源码（自改）": "Let Pilot edit its own source (self-modify)",
  "正在处理…": "Working…",
  "开始自改（{v1} 项）": "Start self-modify ({v1})",
  "生成改造提案（{v1} 项）": "Create change proposal ({v1})",
  "不勾选「自改」时只生成提案，不会修改任何文件。":
    "Without “self-modify”, only a proposal is created — no file is touched.",
  "自改会真的改源码：会话结束后会自动重跑一次自检，用新报告刷新提案。":
    "Self-modify really edits the source; the check runs again afterwards and refreshes the proposal.",
  "已生成改造提案（{v1}），未修改任何文件。勾选「自改」后才会真正执行。":
    "Change proposal {v1} created; no file was touched. Tick “self-modify” to actually apply it.",
  "最近一份改造提案：{v1}（{v2} 项）": "Latest change proposal: {v1} ({v2} items)",
  " · 已按最新自检刷新": " · refreshed from the latest check",
  "最近一次自改：{v1}（会话 {v2}）": "Last self-modify: {v1} (session {v2})",
  "最近一次提案：{v1}（未修改任何文件）": "Last proposal: {v1} (no file was touched)",
  "扫描目标：Pilot 内置源码（{v1}）。": "Scanning Pilot's built-in source ({v1}).",
  "已创建修复会话，正在切换过去。": "Fix session created; switching to it.",
  "已创建修复会话，优化清单在会话队列里：配置模型后发送即可。":
    "Fix session created; the list is waiting in the session queue — send it once a model is configured.",
  "没有发现风险点。": "No risks found.",
  "建议": "Suggestion",
  "依据": "Basis",
  "大文件待量化": "Large file pending measurement",
  "代码结构与拆分决策": "Code structure and split decisions",
  "行数只说明“值得量化一次”，不是拆分建议。已记录决策的文件不会再被提。":
    "A line count only means “measure this once”; it is not a split suggestion. Files with a recorded decision are never raised again.",
  "已有判据、只差决策：{v1} 个文件。":
    "Verdict measured, decision still missing: {v1} file(s).",
  "判据 {v1}": "verdict {v1}",
  "还没量过：{v1} 个文件。先在 pilot/pilot 里跑 split-candidates.mjs 再决定。":
    "Never measured: {v1} file(s). Run split-candidates.mjs in pilot/pilot before deciding.",
  "未量化": "not measured",
  "已记录拆分决策：{v1} 条": "Recorded split decisions: {v1}",
  "{v1} 行": "{v1} lines",
  "已拆分": "Split",
  "决定不拆": "Kept as is",
  "暂缓": "Deferred",
  "该项已标记为人工处理，自检不会自动修改。":
    "Marked for manual handling; the check will not modify it.",
  "{v1} 项需要人工处理（例如疑似凭据），自检不会把它们交给会话自动修改。":
    "{v1} item(s) need manual handling (for example suspected credentials); they are never handed to a session for automatic edits.",
  "本次自检没有发现风险点。": "This run found no risks.",
  "每 {v1} 天": "Every {v1} days",
  "每 {v1} 小时": "Every {v1} hours",
  "自检生成的会话已不存在，请重新自检。":
    "The session created by the check no longer exists; run the check again.",
  "待办积压": "TODO backlog",
  "调试输出": "Debug logging",
  "缺少测试": "Missing tests",
  "硬编码路径": "Hardcoded path",
  "疑似凭据": "Suspected secret",
  "重复文件": "Duplicate file",
  "缺少验证脚本": "Missing verification script",

  // 任务资源抽屉（工作区文件 / 相关链接 / 可用工具 / 会话记录 / 产出文件）
  "任务资源": "Task resources",
  "任务资源分类": "Task resource categories",
  "相关链接": "Links",
  "可用工具": "Tools",
  "新增/修改文件": "Changed files",
  "内置": "Built-in",
  "自写": "Custom",
  "搜索这个会话的问答": "Search this session's Q&A",
  "也可能是内容都被忽略规则隐藏了。":
    "Or everything here is hidden by the ignore rules.",
  "选择会话后，这里会列出对话里出现过的链接。":
    "Pick a session and the links its transcript mentions appear here.",
  "正在收集链接…": "Collecting links…",
  "这个会话还没有链接": "No links in this session yet",
  "对话里出现 http(s) 链接后，会自动汇总到这里。":
    "Once an http(s) link shows up in the transcript it is collected here.",
  "选择会话后，这里会列出这次运行可用的工具。":
    "Pick a session to see the tools its run could use.",
  "这个会话还没有可用工具": "No tools for this session yet",
  "内置、MCP 与自写工具一旦对这次运行开放，就会出现在这里。":
    "Built-in, MCP and custom tools appear here once the run can use them.",
  "选择会话后，这里会按轮次整理提问与回复。":
    "Pick a session to see its instructions and replies, round by round.",
  "正在整理轮次…": "Assembling rounds…",
  "没有匹配的轮次": "No matching rounds",
  "这个会话还没有问答": "This session has no Q&A yet",
  "完成一轮问答后，这里会列出「我的指令 → Pilot 回复」。":
    "After one round it lists your instruction and Pilot's reply.",
  "第 {v1} 轮": "Round {v1}",
  "第 {v1} 轮 · {v2} 条回复": "Round {v1} · {v2} replies",
  "从左侧选择一条链接。": "Pick a link on the left.",
  "从左侧选择一个工具。": "Pick a tool on the left.",
  "从左侧选择一轮问答。": "Pick a round on the left.",
  "从左侧选择一个文件查看内容。": "Pick a file on the left to preview it.",
  "链接已复制": "Link copied",
  "已复制路径": "Path copied",
  "出现 {v1} 次": "Mentioned {v1} times",
  "来自我的提问": "From my message",
  "来自 Pilot 的回复": "From Pilot's reply",
  "协议": "Scheme",
  "路径": "Path",
  "锚点": "Anchor",
  "查询参数": "Query parameters",
  "（空）": "(empty)",
  "提到它的消息": "Message that mentions it",
  "（这句里只有链接本身）": "(that message is just the link)",
  "链接只从会话正文里收集，不抓取内容：这里看到的是提过哪些链接。":
    "Links come from the transcript only; nothing is fetched. This is a list of what was mentioned.",
  "未开放": "Not offered",
  "已开放": "Offered",
  "这个工具没有写说明。": "This tool has no description.",
  "可访问目标": "Reachable targets",
  "输入结构": "Input schema",
  "版本 {v1}": "Version {v1}",
  "清单与运行时一致：这里看到的就是这次运行真实可用的工具集合。":
    "The catalog matches runtime: this is exactly what the run could call.",
  "我的指令": "My instruction",
  "跳到这条回复": "Jump to this reply",
  "这条指令在会话记录里是截断后的版本。":
    "This instruction is stored truncated in the session transcript.",
  "（这一轮没有文字回复）": "(no text reply in this round)",
  "这条回复在会话记录里是截断后的版本。":
    "This reply is stored truncated in the session transcript.",
  "链接来自本次会话正文 · 只汇总不抓取":
    "Links from this session's transcript · listed, never fetched",
  "清单与运行时一致 · 只读展示": "Catalog matches runtime · read-only",
  "按轮次整理的会话记录 · 只读预览":
    "Session transcript by round · read-only preview",
  "在文件夹中打开": "Open containing folder",

  // Session resources, todos and priority pickers.
  "这个会话已不在列表里，可能被删除了。":
    "This session is no longer in the list, so it may have been deleted.",
  "全部待办": "All todos",
  "全部待办：所有会话汇总": "All todos: every session combined",
  "这里是所有会话的待办汇总；发送会把该条待办排进对应会话的队列。":
    "Every session's todos in one place; sending queues one in its own session.",
  "正在汇总所有会话的待办…": "Gathering todos from every session…",
  "没有待办": "No todos",
  "在输入框顶部的待办面板里记一条，或选中正文后加入待办。":
    "Add one in the todo panel above the input, or select text and add it as a todo.",
  "回到这个会话": "Go to this session",
  " · {v1} 项已发送": " · {v1} sent",
  "发送到该会话": "Send to that session",
  "把这条待办发到「{v1}」？": "Send this todo to “{v1}”?",
  "{v1} 项待发送 · 分布在 {v2} 个会话":
    "{v1} pending · across {v2} sessions",
  "新待办优先级": "New todo priority",
  "高优先级": "High priority",
  "中优先级": "Medium priority",
  "低优先级": "Low priority",
  "最急": "Urgent",
  "默认": "Default",
  "可以等": "Can wait",
  "模型服务已连接 · 点击打开模型配置":
    "Model service connected · click to open model settings",
  "尚未配置 API Key · 点击打开模型配置":
    "API key not set · click to open model settings",
  "已连接": "Connected",
  "对方也在忙：运行 {v1} 个会话、排队 {v2} 条":
    "That machine is busy too: {v1} sessions running, {v2} messages queued",
  "运行 {v1} 个会话、排队 {v2} 条（共 {v3} 条）":
    "{v1} sessions running, {v2} messages queued ({v3} in total)",
  "未连接": "Not connected",
  "当前会话调用 {v1} 次": "Called {v1} times in this session",
  "在内置浏览器打开": "Open in the built-in browser",
  "交给系统默认浏览器": "Open in the system browser",
  "系统浏览器": "System browser",
  "展开到整个界面": "Expand to the whole window",
  "收拢到侧边": "Collapse back to the side",
  "设置分组": "Settings sections",
  "测试与工具": "Testing and tools",
  "全部定时任务": "All scheduled tasks",
  "全部定时任务：所有会话汇总": "All scheduled tasks: one list across sessions",
  "定时": "Schedules",
  "定时任务在电脑端运行；关闭客户端后不会触发，重新打开时到点未跑的任务会补跑。":
    "Schedules run on the desktop app. They do not fire while it is closed; missed runs catch up when it opens again.",
  "删除这条定时任务？": "Delete this scheduled task?",
  "上次执行失败": "Last run failed",
  "上次 {v1}": "Last {v1}",
  "最近触发：{v1}": "Recent runs: {v1}",
  "{v1} 已触发": "{v1} started",
  "{v1} 失败": "{v1} failed",
  "已经连续 {v1} 次失败，先暂停或改一下任务描述再试":
    "Failed {v1} times in a row. Pause it or reword the task before trying again.",
  "没有定时任务": "No scheduled tasks",
  "正在汇总所有会话的定时任务…": "Collecting scheduled tasks from every session…",
  "{v1} 项定时任务": "{v1} scheduled tasks",
  "{v1} 项定时任务 · {v2} 项启用 · 分布在 {v3} 个会话":
    "{v1} scheduled tasks · {v2} enabled · across {v3} sessions",
  "转成待办": "Turn into a todo",
  "基于当前会话新建一个副本": "Create a copy of this session",
  "进化历史": "Evolution history",
  "已清理进化记录，当前生效的机制保留不变。":
    "Evolution history cleared; the active mechanism is unchanged.",
  "清理全部进化记录？历次进化轮次与已退役的版本都会被删除，当前生效的机制保留不变。此操作不可撤销。":
    "Clear all evolution history? Past cycles and retired versions are deleted; the active mechanism is unchanged. This cannot be undone.",
  "所有轮次都会保留，不再自动删除；默认按评审分数从高到低显示前 {v1} 轮。":
    "Every cycle is kept until you clear it; the top {v1} by review score are shown by default.",
  "{v1} 轮记录": "{v1} cycles",
  "只看前 {v1} 轮": "Show top {v1} only",
  "展开全部 {v1} 轮": "Show all {v1} cycles",
  "清理历史": "Clear history",
  "还没有进化记录": "No evolution cycles yet",
  "跑过一轮系统进化后，这里会按评分列出每次尝试。":
    "After one evolution cycle, every attempt is listed here by review score.",
  "未采用": "Not adopted",
  "{v1} 分": "{v1} pts",
  "无评分": "Unscored",
  // 系统工具面板（左下角「工具」）
  "系统工具": "System tools",
  "系统工具：这个工作区能用的全部工具": "System tools: every tool available in this workspace",
  "工具按工作区装载，因此先选一个工作区才能看到这套工具。":
    "Tools load per workspace, so pick one before the set appears here.",
  "选择一个工作区后，这里会列出内置、控制、MCP、插件与自写工具。":
    "Once a workspace is selected, built-in, control, MCP, plugin and self-written tools are listed here.",
  "这里是 {v1} 里一次运行可能拿到的全部工具，调用次数是这个工作区所有会话的累计。":
    "Every tool a run in {v1} can reach. Call counts are cumulative across this workspace's sessions.",
  "个可用": "enabled",
  "个用过": "called",
  "工具来源": "Tool source",
  "重新读取工具清单": "Reload the tool list",
  "正在读取工具清单…": "Reading the tool list…",
  "这一栏没有工具": "No tools in this tab",
  "换个来源看看，或者让 Pilot 写一个自写工具。":
    "Try another source, or ask Pilot to write a dynamic tool.",
  "调用 {v1} 次": "{v1} calls",
  "累计调用 {v1} 次；这里的次数只统计已经执行过的调用，失败与拒绝的同样计入。":
    "{v1} calls in total. Only executed calls count, and failures and denials are included.",
  // 系统资源详情弹框
  "本机资源使用：点击查看详情": "Local resource usage: click for details",
  "系统资源详情": "System resource details",
  "这台电脑当前的负载与本机信息，和顶栏那条读数是同一份数据。":
    "Current load and machine details; the same readings as the top bar.",
  "本机信息": "Machine info",
  "系统负载": "System load",
  "架构": "Architecture",
  "总内存": "Total memory",
  "采样于 {v1}": "Sampled at {v1}",
  "这次读不到系统资源，稍后再试。": "System resources are unreadable right now; try again later.",
  "暂时读不到": "Unavailable",
  "{v1} 个逻辑核心 · {v2}": "{v1} logical cores · {v2}",
  "型号未知": "Unknown model",
  "整机占用": "Whole machine",
  "{v1} 已用 / {v2} 总量 · 空闲 {v3}": "{v1} used of {v2} · {v3} free",
  "工作区所在卷暂时读不到": "Workspace volume unavailable right now",
  "工作区所在卷 {v1} 已用 / {v2}": "Workspace volume {v1} used of {v2}",
  // 会话内定时面板
  "先写清楚到点要做什么": "Describe what it should do when it fires",
  "延迟至少 1 分钟": "Delay must be at least 1 minute",
  "起始日期格式要像 2026-11-25": "The start date must look like 2026-11-25",
  "{v1}（从 {v2} 起）": "{v1} (from {v2})",
  "已加入定时任务。": "Added to scheduled tasks.",
  "{v1} 项 · {v2} 项在等": "{v1} tasks · {v2} waiting",
  "到点自动加入队列，电脑端执行": "Queued automatically at the set time, run by the desktop app",
  "到点要让 Pilot 做什么": "What should Pilot do when it fires",
  "分钟后": "minutes from now",
  "分钟一次": "minutes",
  "还没有定时任务：点「新建」、待办上的时钟按钮，或直接在对话里说「20 分钟后…」。":
    "No scheduled tasks yet: hit “New”, the clock button on a todo, or just tell me in chat (for example “in 20 minutes …”).",
  "定时任务筛选": "Filter scheduled tasks",
  "启用中": "Active",
  "项启用中": "active",
  "项已暂停": "paused",
  "没有启用中的定时任务": "No active scheduled tasks",
  "切到「全部」可以看到已暂停的任务，再点「启用」恢复它。":
    "Switch to “All” to see paused tasks, then hit “Enable” to resume one.",
  "在会话输入框上方的「定时任务」面板新建一条，或直接在对话里说「每天 9 点…」，就能给这个会话挂上。":
    "Create one in the “Scheduled tasks” panel above the composer, or just tell me in chat (for example “every day at 9:00 …”), to attach it to this session.",
  // 全部待办
  "待办筛选": "Filter todos",
  "项待发送": "pending",
  "项已发送": "sent",
  "含已发送": "With sent",
  // 反思
  "反思": "Reflection",
  "反思发现": "Reflection findings",
  "启用反思": "Enable reflection",
  "关闭后不再自动反思；仍可在这里点「立即反思」。":
    "Turns off automatic reflection; “Reflect now” still works here.",
  "触发与问题域": "Triggers and topics",
  "报错触发": "On error",
  "一次运行失败后自动反思；10 分钟内的连续失败只跑一次，避免烧额度。":
    "Reflect after a failed run; repeated failures within 10 minutes run once to save quota.",
  "自动触发反思": "On schedule",
  "按版本变化、间隔或每天固定时刻自动反思；到点后一分钟内开始。":
    "Reflect when the app version changes, every N minutes, or at a fixed time each day; it starts within a minute.",
  "反思模型": "Reflection model",
  "默认跟随会话模型；换成独立模型可以让反思不受当前任务上下文影响。":
    "Defaults to the session model; an independent model keeps reflection clear of the current task context.",
  "触发方式": "Trigger mode",
  "升级到新版本后自动反思一次：高速迭代期一版一个行为，按版本切分才看得清这版改了什么。版本长期不变时每 7 天兜底一次。":
    "Reflect once after each upgrade: while the app changes fast, one version means one behaviour, so only a per-version slice shows what that version changed. If the version never changes it still checks in every 7 days.",
  "版本变化时": "When the version changes",
  "版本基线": "Version baseline",
  "上一次反思记录的应用版本": "App version recorded by the last reflection",
  "上次反思：v{v1}；升级后会自动再反思一次。":
    "Last reflected v{v1}; the next upgrade reflects again automatically.",
  "还没有版本基线；下次自动触发时会记下当前版本。":
    "No version baseline yet; the next automatic run records the current version.",
  "按间隔": "Every N minutes",
  "每天固定时刻": "Fixed time each day",
  "间隔分钟": "Interval (minutes)",
  "30 到 10,080 分钟": "30 to 10,080 minutes",
  "每天时刻": "Daily time",
  "24 小时制，例如 09:00": "24-hour clock, e.g. 09:00",
  "问题域": "Topics",
  "两种触发方式可以同时开启；每次反思按选中的问题逐个自问。":
    "Both triggers can be on at once; each reflection asks every selected question in turn.",
  "邮箱配置": "Mailbox settings",
  "收件人、SMTP 登录名和发件人都是这一个地址，也就是自己发给自己；发信失败只记在日志里。":
    "Recipient, SMTP user name and sender are all this one address — Pilot mails you. A delivery failure is only logged.",
  "邮箱地址": "Email address",
  "邮箱服务商": "Mail provider",
  "选常用邮箱会自动填好服务器、端口和加密方式，地址仍然自己填写；用自己的服务器就选「自定义」。":
    "Pick a common provider to fill in the server, port and encryption; the address is still yours to type. Choose Custom for your own server.",
  "自定义": "Custom",
  "邮件发到这个地址，也用它登录 SMTP 和充当发件人；多个地址用逗号分隔时只有第一个参与发信":
    "Mail goes to this address, and it is also the SMTP user name and sender; with several comma-separated addresses only the first is used to sign in and send.",
  "SMTP 服务器": "SMTP server",
  "例如 smtp.qq.com": "e.g. smtp.qq.com",
  "端口": "Port",
  "加密方式": "Encryption",
  "隐式 TLS": "Implicit TLS",
  "不加密": "No encryption",
  "授权码": "App password",
  "已保存授权码，留空则保持不变。":
    "An app password is saved; leave empty to keep it.",
  "在邮箱设置里开启 SMTP 服务后生成的授权码，不是登录密码。":
    "The app password generated after enabling SMTP in your mailbox settings — not your login password.",
  "已发送，请查收。打开邮件通知后才会自动发信。":
    "Sent — check your inbox. Mail is sent automatically only once notifications are on.",
  "清除已保存的授权码": "Clear the saved app password",
  "发送测试邮件": "Send test mail",
  "立即反思": "Reflect now",
  "测试邮件使用已保存的设置，改动后请先点「保存设置」。":
    "Test mail uses saved settings — click Save settings after editing.",
  "只保存反思自己的字段。": "Saves only the reflection fields.",
  "邮件通知": "Email notifications",
  "邮箱地址、SMTP 授权码以及哪些事件发信，都已经移到「设置 → 通知」。":
    "The email address, SMTP app password and the events that send mail now live in Settings → Notifications.",
  "打开通知设置": "Open notification settings",
  "最近反思": "Recent reflections",
  "最多保留 30 条；自主优化会读取这些结论作为信号。":
    "Up to 30 kept; self-optimization reads them as signals.",
  "还没有反思记录。": "No reflections yet.",
  "（没有摘要）": "(no summary)",
  "{v1} 条发现": "{v1} findings",
  "邮件已发送到 {v1}": "Mail sent to {v1}",
  "邮件未发送：{v1}": "Mail not sent: {v1}",
  "报告已记录，但邮件未发送：{v1}": "Report saved, but no mail was sent: {v1}",
  "未知原因": "unknown reason",
  "清空记录": "Clear records",
  "反思完成：{v1} 条发现。": "Reflection finished: {v1} findings.",
  "已发送，请查收。": "Sent — check your inbox.",
  "还没填写邮箱地址，通知邮件发不出去。":
    "No email address yet, so notification mail cannot be sent.",
  "还没填写 SMTP 服务器，通知邮件发不出去。":
    "No SMTP server yet, so notification mail cannot be sent.",
  "还没有保存 SMTP 授权码，发信会被服务器拒绝。":
    "No SMTP app password is saved yet; the server will reject the mail.",
  "已开启邮件通知，需要先填写邮箱地址。":
    "Email notifications are on, so set an email address first.",
  "邮件通知未启用：{v1}":
    "Email notifications stay off for now: {v1}",
  "授权码改动还没保存：请先点「保存设置」，再点这里。":
    "The app password change is not saved yet — click Save settings first, then retry.",
  "测试邮件发送失败。": "Test mail failed to send.",
  "记录已清空。": "Records cleared.",
  "反思间隔需要在 {v1} 到 {v2} 分钟之间。":
    "The reflection interval must be between {v1} and {v2} minutes.",
  "每天触发时刻需要是 24 小时制的 HH:mm。":
    "The daily time must be HH:mm on a 24-hour clock.",
  "SMTP 端口需要在 1 到 65535 之间。": "The SMTP port must be between 1 and 65535.",
  "通知配置": "Notification settings",
  "所有邮件通知集中在这里：开启就发，关闭就不发；列表按推荐优先级排序。":
    "Every email notification lives here: on means it is sent, off means it is not. The list is ordered by recommended priority.",
  "邮件通知总开关": "Email notifications",
  "关闭后下面勾选的任何事件都不会发信，已有的通知也不会补发。":
    "When off, none of the events below are mailed and nothing is backfilled.",
  "共 {v1} 类通知，已选 {v2} 类。未勾选的事件不会发信。":
    "{v1} notification types, {v2} selected. Unchecked events are never mailed.",
  "至少选择一个反思问题域。": "Pick at least one reflection topic.",
  "Pilot 按升级、报错或你选的时刻对自己提问：会话压缩、存储、页面设计、项目结构、代码、执行效率、输出质量和交互体验哪里还能更好。":
    "Pilot asks itself on upgrade, on error or at a schedule you pick: where can session compaction, storage, page design, project structure, code, execution efficiency, output quality and interaction still improve.",
  "自主优化": "Self-optimization",
  "按信号在护栏内自己开一轮修复会话":
    "Driven by signals, open one repair session inside the guardrails",
  "按模块扫描，找出问题模块并修复": "Scan module by module, find the problem module and fix it",
  "按问题域对自己提问，结论进入自主优化信号":
    "Ask itself per topic; the findings feed the self-optimization signals",
  "自学习循环：运行统计、画像提案与评审、回滚":
    "Learning loop: run statistics, profile proposals and review, rollback",
  "进化功能": "Evolution features",
  "反思设置已保存。": "Reflection settings saved.",
  "运行记录": "Run records",
  "源码自检": "Source self-check",
  "已开会话": "Session opened",
  "快照范围": "Snapshot scope",
  "全部文件：工作区里未被排除的文件都保存，回退时一并恢复，代价是大型目录会占满回退点空间。仅源码、文档与配置：只保存代码类文件，回退只覆盖这些文件，不会删除或恢复其它内容。":
    "All files: every file not excluded in the workspace is saved and restored together, at the cost of large folders filling up the checkpoint budget. Source, docs and config only: only code-like files are saved, so a rollback touches nothing else.",
  "仅源码、文档与配置": "Source, docs and config only",
  "已跳过": "Skipped",
  "跳过此目录": "Skip this folder",
  "仅源码": "Source only",
  "全部文件": "All files",
  "按当前跳过路径估算：全部文件 {v1} 个 / {v2}；仅源码、文档与配置 {v3} 个 / {v4}。":
    "Estimated with the current skipped paths: {v1} files / {v2} for all files; {v3} files / {v4} for source, docs and config only.",
  "只扫描了一部分，实际数字会更大。": "Only part of the workspace was scanned, so the real numbers are larger.",
  "正在统计这个工作区的文件…": "Counting files in this workspace…",
  "无法统计这个工作区：{v1}": "Could not count this workspace: {v1}",
  "回退时只覆盖这个范围里的文件": "A rollback only overwrites files inside this scope",
  "这次快照放不下以下目录（超出单次快照的大小预算），回退时不会恢复它们：":
    "This snapshot could not fit the folders below (past the per-snapshot size budget), so a rollback will not restore them:",
  "工作区里有 {v1} 个目录不会进入回退点：{v2}。回退时不会恢复它们，可在回退点面板里跳过。":
    "{v1} folder(s) in this workspace will not enter a checkpoint: {v2}. A rollback will not restore them; you can skip them from the checkpoint panel.",
  "只扫描了工作区的一部分，已扫到的 {v1} 等目录不会进入回退点；回退时不会恢复它们，可在回退点面板里跳过。":
    "Only part of the workspace was scanned; folders such as {v1} will not enter a checkpoint, so a rollback will not restore them. You can skip them from the checkpoint panel.",
  "自主优化闭环": "Self-optimization loop",
  "Pilot 定时把运行记录、内视结果、源码自检与反思结论汇总成一份信号清单，在护栏内只挑一件事，用普通会话去修。取舍类问题（页面设计、项目结构、交互体验、输出质量）只列不自动动手；开出来的会话照常走沙箱与审批，不打开「允许自动动手」时什么都不会改。":
    "On a schedule Pilot folds run records, self-check results, source risks and reflection findings into one signal list, then picks exactly one item and fixes it in a normal session. Trade-off topics (page design, project structure, interaction experience, output quality) are listed but never fixed automatically; every session still goes through the sandbox and approvals, and with 'allow automatic fixes' off nothing is changed.",
  "待处理": "Open",
  "已处理": "Done",
  "不打算做": "Won't do",
  "处理状态": "Status",
  "本轮未提问：{v1}": "Not asked this round: {v1}",
  "这条结论没有指出代码位置，只能当作观察看。":
    "This finding points at no code location, so treat it as an observation only.",
  "本轮证据（摘要 {v1} / 全文 {v2} 字符）":
    "Evidence this round (preview {v1} / full {v2} chars)",
  "本轮证据（{v1} 字符）": "Evidence this round ({v1} chars)",
  "今日已用": "Used today",
  "运行状态": "Run state",
  "已关闭 · 关闭时只能手动跑一轮，且不会自动动手。":
    "Off · you can still run one round by hand, but it will never act on its own.",
  "优化间隔": "Optimization interval",
  "关闭定时优化": "Turn off scheduled optimization",
  "开启定时优化": "Turn on scheduled optimization",
  "重新读取状态": "Reload state",
  "立即分析一轮": "Analyze now",
  "上次分析：{v1}": "Last analysis: {v1}",
  "今日指令已用 {v1}/{v2} 字符": "{v1}/{v2} prompt characters used today",
  "护栏": "Guardrails",
  "两道开关都必须由你手动打开。每日预算按滚动的 24 小时统计：用完只出清单。同一项 24 小时内只自动处理一次，需要人判断的项永远不进自动队列；反思里的页面设计、项目结构、输出质量、交互体验四类就是只进清单不自动动手。":
    "Both switches have to be turned on by you. The daily budget rolls over 24 hours: once it is used up Pilot only produces the list. Each item is auto-handled at most once per 24 hours, and anything needing human judgement never enters the auto queue — the four reflection topics page design, project structure, output quality and interaction experience are listed only.",
  "按间隔自动分析": "Analyze on a schedule",
  "只读采集信号并生成清单，不改任何文件。":
    "Collects signals read-only and produces a list; it never changes a file.",
  "允许自动动手": "Allow automatic fixes",
  "每轮最多开一个普通会话去修。审批策略、沙箱、权限规则都不受影响，被拒绝时这一轮只记失败。":
    "At most one normal session per round does the work. Approval policy, sandbox and permission rules stay untouched; a denial is recorded as a failed action.",
  "每日自动会话上限": "Daily automatic session limit",
  "超出后只出清单，0 表示永不自动动手。":
    "Beyond it Pilot only lists findings; 0 means it never acts automatically.",
  "每日指令字符上限": "Daily prompt character limit",
  "单条指令超预算会被截断并标注。":
    "A prompt over budget is truncated and marked as truncated.",
  "信号": "Signals",
  "还没有分析过。点「立即分析一轮」生成第一份信号。":
    "No analysis yet — click Analyze now to produce the first set of signals.",
  "暂无信号。": "No signals yet.",
  "本轮发现": "Findings this round",
  "高 {v1} 项 · 需人工确认 {v2} 项 · 本轮动手 {v3} 次。":
    "{v1} high · {v2} needing a human · {v3} action(s) taken this round.",
  "这一块只列出结论与证据，不含被扫描文件的内容。":
    "This section only lists conclusions and evidence, never the contents of scanned files.",
  "这一轮没有发现需要处理的信号。": "This round found nothing to act on.",
  "还没有分析结果。": "No analysis yet.",
  "需人工确认": "Needs a human",
  "动作记录": "Actions",
  "每一轮的动作都记账：为什么动手、为什么跳过、为什么失败。":
    "Every round records its actions: why it acted, why it skipped, why it failed.",
  "这一轮没有产生动作。": "This round produced no actions.",
  "指令 {v1} 字符": "{v1} prompt characters",
  "历史轮次": "Past rounds",
  "保留最近 {v1} 轮，供你回看健康分的变化。":
    "Keeps the last {v1} rounds so you can follow the health score.",
  "健康分 {v1}": "Score {v1}",
  "{v1} 项信号": "{v1} signals",
  "动过手": "Acted",
  "未动手": "No action",
  "还没有历史轮次。": "No past rounds yet.",
  "可用运行样本": "Usable runs",
  "运行成功率": "Success rate",
  "工具错误率": "Tool error rate",
  "内视异常": "Self-check issues",
  "源码风险": "Source risks",
  "外观与语言": "Appearance and language",
  "主题与字号选中后立刻预览，点底部的「保存设置」才写入；界面语言保存后整页刷新一次。":
    "Theme and font size preview as soon as you pick them and are written only when you press Save; changing the interface language reloads the page once.",
  "会话 · 复盘 · 评估": "Sessions · Review · Evaluation",
  "所有模型都从这里配置。会话、复盘和评估只引用资源；密钥仅保存在本机并加密。":
    "Every model is configured here. Sessions, review and evaluation only reference these resources; keys are encrypted and kept on this machine.",
  "模型：会话、复盘与评估引用的全部端点":
    "Models: every endpoint referenced by sessions, review and evaluation",
  "模型密钥与端点见左下角「模型」。":
    "Model keys and endpoints live in “Models” at the bottom left.",
  "基础": "Basics",
  "运行与权限": "Runtime and permissions",
  "服务与记录": "Services and records",
  "改动只对下一次任务生效，正在跑的那一轮不受影响。":
    "Changes apply to the next run; the one already running is unaffected.",
  "对话卡点":
    "Run trail",
  "看这次运行停在哪一步、停了多久":
    "See which step a run stopped at, and for how long",
  "（没有匹配的日志）":
    "(no matching logs)",
  "运行日志":
    "Runtime log",
  "主进程健康、副线队列、进行中的会话与最近日志都在这里。会话看起来「卡住」时，先看第一行：延迟和卡顿为 0 说明主进程没被堵，慢在模型或网络。":
    "Main-process health, the background queue, running sessions and recent logs all live here. When a session looks stuck, read the first line: a latency and stall count of 0 means the main process is not blocked, so the delay is in the model or the network.",
  "每 4 秒自动刷新，关闭后只看手动刷新结果":
    "Refreshes every 4 seconds; turn it off to see only manual refreshes",
  "自动刷新中":
    "Auto-refreshing",
  "已暂停刷新":
    "Refresh paused",
  "读取运行状态失败：{v1}":
    "Failed to read runtime state: {v1}",
  "事件循环延迟":
    "Event loop latency",
  "最差 {v1}，累计卡顿 {v2} 次":
    "Worst {v1}, {v2} stalls in total",
  "主进程已运行":
    "Main process up for",
  "启动于 {v1}":
    "Started at {v1}",
  "副线队列":
    "Background queue",
  "同机": "Same PC",
  "电脑": "Computer",
  "同一台电脑的 Pilot 挂在同一个电脑图标下": "Pilots on the same computer sit under one computer icon",
  "同一时刻只跑一个，有会话时主动让路":
    "One job at a time, and it yields while a session runs",
  "进行中的会话":
    "Running sessions",
  "按启动时间，最久的在最前":
    "By start time, longest first",
  "正在跑什么":
    "What is running",
  "副线任务与对话并行，任一副线阻塞都不会挡住对话":
    "Background work runs alongside the conversation; a stuck background job never blocks it",
  "查看卡点":
    "View trail",
  "当前没有进行中的会话。":
    "No sessions are running right now.",
  "排队于 {v1}":
    "Queued at {v1}",
  "，让路 {v1} 次":
    ", yielded {v1} time(s)",
  "问题聚合":
    "Issue summary",
  "最近 {v1} 条日志按领域与事件归并，先看这里再翻明细":
    "The last {v1} log entries grouped by area and event; read this before the details",
  "{v1} 次":
    "{v1} time(s)",
  "最近日志里没有错误或警告。":
    "No errors or warnings in the recent log.",
  "日志明细":
    "Log details",
  "写盘前已脱敏；正文与密钥不会出现在这里":
    "Redacted before writing; message bodies and keys never appear here",
  "按领域筛选":
    "Filter by area",
  "全部领域":
    "All areas",
  "搜索事件或细节":
    "Search events or details",
  "打开日志目录":
    "Open log folder",
  "没有匹配的日志。":
    "No matching logs.",
  "显示最近 {v1} 条（共扫描 {v2} 条）。":
    "Showing the latest {v1} of {v2} scanned entries.",
  "这个会话当前没有运行中的任务。":
    "This session has no running task right now.",
  "主进程自身有卡顿（延迟 {v1}），先看运行日志里的 runtime 事件。":
    "The main process itself is stalling (latency {v1}); check the runtime events in the runtime log first.",
  "主进程响应正常（延迟 {v1}），慢的地方在下面这个节点。":
    "The main process responds normally (latency {v1}); the delay is in the node below.",
  "看这次运行停在哪一步、停了多久；再决定是等、是停、还是去看日志。":
    "See which step this run stopped at and for how long, then decide whether to wait, stop it, or open the log.",
  "准备运行":
    "Preparing",
  "空闲":
    "Idle",
  "空闲时重启":
    "Restart when idle",
  "取消空闲重启":
    "Cancel idle restart",
  "取消空闲重启失败：{v1}":
    "Could not cancel the idle restart: {v1}",
  "不打断正在执行的任务，全部结束后自动安装并重启":
    "Without interrupting running tasks: install and restart once they all finish",
  "已排定空闲重启：{v1} 个任务全部结束后自动安装并重启。":
    "Idle restart is queued: once all {v1} task(s) finish, Pilot installs and restarts automatically.",
  "正在安装更新并重启…":
    "Installing the update and restarting…",
  "已结束":
    "Finished",
  "第 {v1} 步 · 已调用工具 {v2} 次":
    "Step {v1} · {v2} tool call(s)",
  "节点轨迹":
    "Node timeline",
  "新的在上；每一步都带时间，可用来判断是哪一段突然不动了":
    "Newest first; every step is timestamped so you can see which stretch stopped moving",
  "还没有事件。运行一次任务后这里会逐条记下每个节点。":
    "No events yet. Run a task once and every node is recorded here.",
  "同一时刻的其他负载":
    "Other load at the same time",
  "副线任务不会阻塞对话，但能解释「为什么慢了一点」":
    "Background jobs never block the conversation, but they explain why something felt slower",
  "排队中":
    "Queued",
  "用时 {v1}":
    "Took {v1}",
  "副线队列是空的。":
    "The background queue is empty.",
  "主进程延迟 {v1}，累计卡顿 {v2} 次。":
    "Main-process latency {v1}, {v2} stalls in total.",
  "复制轨迹":
    "Copy trail",
  "超级 Pilot":
    "Super Pilot",
  "未能打开应急窗口":
    "Could not open the emergency window",
  "未能启动":
    "Failed to start",
  "启动中":
    "Starting",
  "就绪":
    "Ready",
  "超级 Pilot（应急通道）":
    "Super Pilot (emergency channel)",
  "Pilot 自己出问题时用它修自己。它有自己的存储、回退点与运行器，不排队也不参与回退点维护，所以主引擎卡住时仍能发指令。它拥有自身源码与配置的完整读写权限，但不改会话与设置。":
    "Use it to repair Pilot when Pilot itself misbehaves. It has its own store, checkpoints and runner, never queues and never joins checkpoint maintenance, so it still takes instructions while the main engine is stuck. It has full read/write access to its own source and config, but does not touch sessions or settings.",
  "Pilot 自己出问题时用它修自己。它有自己的存储、回退点与运行器，不排队也不参与回退点维护，所以主引擎卡住时仍能发指令。它能读写自己的应急目录与配置，但不改会话与设置。":
    "Use it to repair Pilot when Pilot itself misbehaves. It has its own store, checkpoints and runner, never queues and never joins checkpoint maintenance, so it still takes instructions while the main engine is stuck. It can read and write its own emergency directory and config, but does not touch sessions or settings.",
  "刷新状态":
    "Refresh status",
  "正在打开…":
    "Opening…",
  "打开超级 Pilot 窗口":
    "Open the Super Pilot window",
  "未配置模型":
    "No model configured",
  "完全自主档":
    "Full autonomy",
  "已生效":
    "Active",
  "未生效":
    "Inactive",
  "读写、联网、改自身源码都不逐次确认":
    "File writes, network access and source edits need no confirmation",
  "读写、联网、改配置都不逐次确认":
    "File writes, network access and config edits need no confirmation",
  "原因未知":
    "Unknown reason",
  "最近错误":
    "Latest error",
  "数据面目录":
    "Data directory",
  "工作区（自身源码）":
    "Workspace (its own source)",
  "工作区（应急目录）":
    "Workspace (emergency directory)",
  "模型通道来源":
    "Model channel",
  "已从主客户端继承；主客户端读不出来时用自己存下的那份":
    "Inherited from the main client; falls back to its own saved copy when the main client cannot be read",
  "独立配置：主客户端不可用时仍然可用":
    "Own configuration: works even when the main client is unavailable",
  "应急会话":
    "Emergency session",
  "应急窗口里的「一键抢救」会取消卡住的运行、放掉待批审批，并把每一步成功与否列出来。它不能绕过 JS 单线程：主进程被同步死循环堵住时，正确出路仍是重启应用，日志面板能看到当时的延迟。":
    "“Rescue” in the emergency window cancels stuck runs, releases pending approvals and lists whether each step succeeded. It cannot bypass the single JS thread: when a synchronous loop blocks the main process, restarting stays the right fix, and the log panel shows the latency at the time.",
  "正在连接…":
    "Connecting…",
  "开始运行":
    "Run started",
  "步":
    "steps",
  "工具结果":
    "Tool result",
  "上下文压缩":
    "Context compacted",
  "条":
    "messages",
  "运行结束":
    "Run finished",
  "桥不可用：请从主界面的设置里重新打开这个窗口。":
    "Bridge unavailable: reopen this window from Settings in the main window.",
  "已发出，等待超级 Pilot 接管…":
    "Sent, waiting for Super Pilot to pick it up…",
  "指令已进入运行。":
    "The instruction is now running.",
  "发送失败":
    "Send failed",
  "已请求取消。":
    "Cancellation requested.",
  "已换新会话。":
    "Started a new session.",
  "换会话失败":
    "Could not start a new session",
  "抢救完成：所有动作都成功。":
    "Rescue finished: every action succeeded.",
  "抢救完成，但有动作失败，见左侧明细。":
    "Rescue finished with failures; see the details on the left.",
  "完全自主档已生效：读写、联网、改自身源码都不再逐次确认。":
    "Full autonomy is active: file writes, network access and source edits are no longer confirmed one by one.",
  "完全自主档已生效：读写、联网、改配置都不再逐次确认。":
    "Full autonomy is active: file writes, network access and config edits are no longer confirmed one by one.",
  "完全自主档未生效":
    "Full autonomy is not active",
  "应急通道 · 独立数据面 · 全权限":
    "Emergency channel · Own data store · Full permissions",
  "通道来源":
    "Channel source",
  "已从主客户端继承模型通道":
    "Model channel inherited from the main client",
  "独立配置（主客户端不可用时仍可用）":
    "Own configuration (still works when the main client is unavailable)",
  "动作":
    "Actions",
  "换新会话":
    "New session",
  "一键抢救":
    "Rescue",
  "打开数据目录":
    "Open data folder",
  "「一键抢救」只做放开卡住的东西：取消主引擎所有运行、放掉待批审批、停止这里的运行。它不改任何业务数据。":
    "“Rescue” only releases what is stuck: it cancels every main-engine run, releases pending approvals and stops runs here. It changes no business data.",
  "运行轨迹":
    "Run timeline",
  "还没有事件。发一条指令就能看到步骤。":
    "No events yet. Send an instruction to see the steps.",
  "这个窗口用于修 Pilot 自己。示例：":
    "This window repairs Pilot itself. Examples:",
  "「读一下运行日志，找出最近一次对话卡住的原因并修掉」":
    "\"Read the runtime log, find why the last conversation got stuck and fix it\"",
  "「检查回退点维护是否还在占住主线程，必要时调低上限」":
    "\"Check whether checkpoint maintenance is still holding the main thread, and lower the cap if needed\"",
  "告诉超级 Pilot 要修什么（Ctrl+Enter 发送）":
    "Tell Super Pilot what to fix (Ctrl+Enter to send)",
  "取消运行":
    "Cancel run",
  "它不看主界面的设置：审批固定「全部自动 + 完全自主」，改自身源码后能直接构建验证。":
    "It ignores the main window's settings: approvals are fixed to “all automatic + full autonomy”, so it can edit its own source and build to verify right away.",
  "它不看主界面的设置：审批固定「全部自动 + 完全自主」，改完可在本机验证。":
    "It ignores the main window's settings: approvals are fixed to “all automatic + full autonomy”, so changes can be verified on this machine.",
  "会话报告": "Session report",
  "这一轮做了什么、改了什么、验证过没有":
    "What this run did, what it changed, and whether it was verified",
  "这一轮改了什么、验证过没有；复制或存成 Markdown 交给别人看。":
    "What changed this run and whether it was verified. Copy it or save it as Markdown to hand to someone else.",
  "报告只读，不含任何凭据。": "The report is read-only and contains no credentials.",
  "正在汇总这一轮…": "Summarizing this run…",
  "这一轮还没有可报告的运行。": "This run has nothing to report yet.",
  "已验证": "Verified",
  "未验证": "Not verified",
  "改了 {v1} 个文件": "{v1} files changed",
  "{v1} 次失败": "{v1} failures",
  "复制 Markdown": "Copy Markdown",
  "保存为 Markdown": "Save as Markdown",
  "已保存到 {v1}": "Saved to {v1}",
  "Hook 规则": "Hook rules",
  "规则文件放在工作区的 .pilot/hooks/*.md：正则需要一行说明，命中时给模型一句提示，action 为 block 时拦下那一次调用。规则不能执行命令，也不能放宽权限或沙箱判定。":
    "Rule files live in the workspace at .pilot/hooks/*.md: a pattern needs one line of explanation, a match shows the model that hint, and action block stops that single call. Rules cannot run commands and cannot loosen permission or sandbox decisions.",
  "先打开一个工作区。": "Open a workspace first.",
  "工作区钩子当前是关闭的（运行参数里的「工作区钩子」）。规则仍然可以编辑，但不会生效。":
    "Workspace hooks are currently off (Run settings → Workspace hooks). Rules can still be edited, but they will not take effect.",
  "还没有规则。常见写法：命令执行里匹配 rm -rf 并设为阻断，或写文件里匹配 console.log 并设为提示。":
    "No rules yet. Common patterns: match rm -rf on command calls and block it, or match console.log on file writes and warn.",
  "有 {count} 个规则文件没被采用：": "{count} rule files were not loaded:",
  "另有 {count} 条命令钩子（.pilot/hooks.json：pre_tool {pre} / post_edit {post} / stop {stop}）。命令钩子需要直接编辑该文件。":
    "Plus {count} command hooks (.pilot/hooks.json: pre_tool {pre} / post_edit {post} / stop {stop}). Command hooks have to be edited in that file directly.",
  "没有命令钩子。需要跑 lint、跑测试这类动作时，直接编辑 .pilot/hooks.json。":
    "No command hooks. For things like running lint or tests, edit .pilot/hooks.json directly.",
  "规则名": "Rule name",
  "生效时机": "Applies to",
  "处理方式": "Action",
  "正则": "Pattern",
  "大小写不敏感，匹配对象由生效时机决定":
    "Case-insensitive; what it matches depends on when it applies",
  "给模型的说明": "Message for the model",
  "命中时原样显示": "Shown as-is when it matches",
  "先问用户，再强推远端分支。": "Ask the user first, then force-push the remote branch.",
  "保存规则": "Save rule",
  "新建规则": "New rule",
  "删除规则「{name}」？这会从工作区删掉 {source}，无法撤销。":
    "Delete rule “{name}”? This deletes {source} from the workspace and cannot be undone.",
  "已删除 {name}。": "Deleted {name}.",
  "已新建规则 {name}（{source}）。": "Created rule {name} ({source}).",
  "名称与正则不能为空，且正则必须能编译。":
    "Name and pattern are required, and the pattern has to compile.",
  "工作区导出与导入": "Export and import a workspace",
  "把整个工作区打成一个 .zip 包，在另一台机器的 Pilot 里完整恢复。":
    "Pack the whole workspace into one .zip and restore it in Pilot on another machine.",
  "导出": "Export",
  "导入": "Import",
  "导出这个工作区（可勾选范围，含密钥）":
    "Export this workspace (pick what to include, secrets optional)",
  "从 .pilotpack.zip 导入工作区": "Import a workspace from a .pilotpack.zip",
  "还没有打开工作区：先在工作区列表里选一个再导出。":
    "No workspace is open yet: pick one in the workspace list first.",
  "会话与任务": "Sessions and tasks",
  "全部会话、消息、待办、计划、评审报告与定时任务。":
    "Every session, message, todo, plan, review report and scheduled task.",
  "按 .gitignore 与内置排除规则跳过 node_modules、.git 等目录。":
    "Skips node_modules, .git and similar folders via .gitignore and the built-in rules.",
  "检查点快照": "Checkpoint snapshots",
  "可以让导入端回退到导出时的文件状态，体积较大。":
    "Lets the other machine roll back to the exported file state; this makes the package much larger.",
  "条待办": "todos",
  "个定时任务": "scheduled tasks",
  "个检查点文件": "checkpoint files",
  "条密钥": "secrets",
  "导入失败": "Import failed",
  "这个包会以明文包含密钥": "This package carries secrets in plaintext",
  "SMTP 授权码与测试验证码会以可读文本写进 .zip。任何拿到这个文件的人都能读到它们；导入后会用本机 safeStorage 重新加密。":
    "The SMTP password and the test verification code are written into the .zip as readable text. Anyone who gets this file can read them; importing re-encrypts them with safeStorage on this machine.",
  "我了解此包含明文密钥，会妥善保管":
    "I understand this package holds plaintext secrets and will keep it safe",
  "已导出": "Exported",
  "包含 {v1} 个会话、{v2} 个文件、{v3}": "Contains {v1} sessions, {v2} files, {v3}",
  "已写出导出包": "Package written",
  "；其中 {v1} 条密钥为明文": "; {v1} secrets inside are plaintext",
  "正在打包…": "Packing…",
  "导出为 .zip": "Export as .zip",
  "导出 PDF": "Export PDF",
  "导出 Word": "Export Word",
  "已导出到 {v1}": "Saved to {v1}",
  "导出失败：{v1}": "Export failed: {v1}",
  "没有可导出的内容": "Nothing to export",
  "预览已截断，导出内容不完整": "Preview was truncated; the export is incomplete",
  "导出为 PDF，版面与当前预览一致":
    "Export as PDF with the same layout as the preview",
  "导出为 Word（.docx），可在 Word / WPS 里继续编辑":
    "Export as Word (.docx) for further editing in Word or WPS",
  "导入会先选一个导出包，再选目标文件夹；包里的文件、会话、待办、定时任务与设置会合并进本机，同名会话按 id 去重。如果会覆盖目标目录里的同名文件或本机同名设置，会先弹窗列出明细让你确认。":
    "Importing asks for a package first, then for a target folder. Files, sessions, todos, scheduled tasks and settings are merged into this machine; sessions are deduplicated by id. If existing files in the target folder or local settings would be overwritten, you are shown the details and asked to confirm first.",
  "如果包里带了密钥，导入时会用它重新加密写回本机，包文件本身可以直接删除。":
    "If the package carries secrets, importing re-encrypts them for this machine, so the package itself can be deleted afterwards.",
  "正在读取导出包…": "Reading the package…",
  "包较大时可能需要几分钟，请不要关闭窗口。":
    "A large package can take a few minutes; please keep this window open.",
  "已导入「{v1}」": "Imported “{v1}”",
  "包里没有可导入的内容": "The package had nothing to import",
  "打开这个工作区": "Open this workspace",
  "正在导入…": "Importing…",
  "选择导出包并导入": "Choose a package and import",
  "工作区已导入。": "Workspace imported.",
  "全局链接": "Global links",
  "全局资源": "Global resources",
  "会话检索": "Session search",
  "全局文档": "Global documents",
  "链接": "Links",
  "文档": "Documents",
  "全局会话：所有会话的提问与回复，可按项目、会话筛选":
    "All sessions: every question and answer across sessions, filterable by project and session",
  "全局链接：所有会话里出现过的网址":
    "Global links: every URL that appeared in any session",
  "全局文档：所有会话产出的办公文档与 Markdown 报告，不含代码与脚本":
    "Global documents: office files and Markdown reports sessions produced, excluding code and scripts",
  "所有会话里出现过的网址，按项目与会话筛选后可直接打开。":
    "Every URL that appeared in a session, filterable by project and session and openable right here.",
  "所有会话产出的办公文档与 Markdown 报告，不含代码与脚本。":
    "Office files and Markdown reports sessions produced; code and scripts are excluded.",
  "搜索网址、域名或上下文": "Search URL, host or context",
  "搜索文件名、路径或类型": "Search file name, path or type",
  "搜索链接": "Search links",
  "搜索文档": "Search documents",
  "按项目筛选": "Filter by project",
  "全部项目": "All projects",
  "按会话筛选": "Filter by session",
  "全部会话": "All sessions",
  "匹配 {v1} / 共 {v2} 条": "Matched {v1} of {v2}",
  "共 {v1} 条": "{v1} in total",
  "正在汇总…": "Collecting…",
  "没有匹配的条目": "Nothing matched",
  "换一个关键词，或把项目与会话筛选放宽。":
    "Try another keyword, or loosen the project and session filters.",
  "会话里出现过的网址会汇总到这里。": "URLs mentioned in sessions show up here.",
  "会话写出过的 Word、Excel、PowerPoint、PDF 与 Markdown 会汇总到这里。":
    "Word, Excel, PowerPoint, PDF and Markdown files sessions wrote show up here.",
  "条链接": "links",
  "份文档": "files",
  "在浏览器打开": "Open in browser",
  "预览": "Preview",
  "用本机办公软件打开；预览排版不对时用它兜底":
    "Open with the office app on this machine; use it when the preview layout is off",
  "本机应用": "Local app",
  "链接来自会话正文，同一个会话里重复提到的网址只列一次。":
    "Links come from session text; a URL mentioned twice in one session is listed once.",
  "文档来自会话里成功的 write/edit 调用，按扩展名收录；代码、脚本与数据文件不在其中。":
    "Documents come from successful write/edit calls in sessions and are collected by extension; code, scripts and data files are excluded.",
  "命令面板": "Command palette",
  "搜索命令：新建任务、设置、切换视图…":
    "Search commands: new task, settings, switch view…",
  "Esc 关闭": "Esc to close",
  "没有匹配的命令": "No matching commands",
  "操作": "Actions",
  "视图": "Views",
  "添加工作区": "Add workspace",
  "管理工作区": "Manage workspaces",
  "切换主题": "Toggle theme",
  "导出工作区包": "Export workspace pack",
  "导入工作区包": "Import workspace pack",

  // 浏览器多账号页与侧栏入口
  "账号": "Accounts",
  "浏览器账号": "Browser accounts",
  "浏览器账号：同一个平台可以同时登几个号，各自一份 profile":
    "Browser accounts: several accounts on one platform, each with its own profile",
  "多账号登录": "Multi-account sign-in",
  "一个账号一份独立的浏览器 profile 加一个固定调试端口，登录态互不覆盖——所以同一个平台可以同时登几个号。账号库全局共享，任何工作区、任何会话都能用。":
    "Each account gets its own browser profile and a fixed debug port, so sign-ins never overwrite each other and one platform can host several accounts at once. The registry is global: every workspace and every session can use it.",
  "个账号": "accounts",
  "个已打开": "running",
  "个平台": "platforms",
  "账号操作": "Account actions",
  "登记账号": "Add account",
  "重新读取账号状态": "Reload account state",
  "平台": "Platform",
  "小红书 / xiaohongshu": "e.g. xiaohongshu",
  "账号名": "Account name",
  "登录后看到的昵称，比如 慵懒的嘿": "The nickname you see after signing in",
  "未探测到 Edge / Chrome，先装一个再来": "No Edge or Chrome found; install one first",
  "登记这个账号": "Register this account",
  "profile 目录会自动建在 {v1} 下，不随工作区清理而丢。":
    "The profile directory is created under {v1} and survives workspace cleanup.",
  "正在读取账号库…": "Reading the account registry…",
  "还没有登记账号": "No accounts yet",
  "先「登记账号」，再点「打开」拉起它自己的浏览器窗口，在里面登录一次。":
    "Add an account, then click Open to launch its own browser window and sign in there.",
  "本会话有同平台多个账号": "Several accounts on one platform in this session",
  "先选一个平台：直接写平台名或 slug，比如 小红书 / xiaohongshu。":
    "Pick a platform first: type a name or slug, e.g. xiaohongshu.",
  "给这个号起个名字，登录后才能分清是谁。":
    "Give this account a name so you can tell them apart after signing in.",
  "已登记账号「{v1}」。点「打开」拉起它自己的浏览器窗口，登录一次即可长期保留。":
    "Account \"{v1}\" registered. Click Open to launch its own browser window; sign in once and it stays.",
  "「{v1}」的浏览器已拉起，登录一次就长期有效。":
    "\"{v1}\" browser launched; sign in once and it persists.",
  "本会话的同平台旧号「{v1}」已解绑：每个平台只绑一个。":
    " The previous {v1} account in this session was unbound: one account per platform.",
  "先打开一个会话，再决定这个账号归它用。":
    "Open a session first, then decide which account it uses.",
  "「{v1}」已绑定到本会话。": "\"{v1}\" is now bound to this session.",
  "「{v1}」已从本会话解绑。": "\"{v1}\" is no longer bound to this session.",
  "本会话的{v1}只留「{v2}」。": "This session keeps only \"{v2}\" for {v1}.",
  "本会话的{v1}已定为「{v2}」，旧号「{v3}」已解绑。":
    "This session now uses \"{v2}\" for {v1}; the previous account \"{v3}\" was unbound.",
  "这个会话还留着 {v1} 个{v2}账号（{v3}），是旧版本留下的。每个平台只该留一个，点其中一个的「只用它」即可收敛。":
    "This session still has {v1} {v2} accounts ({v3}) left over from an older version. Keep one per platform: click Use only this on the one you want.",
  "删除账号「{v1}」？它独占的 profile 目录 {v2} 会一起删掉，登录态随之失效。":
    "Delete account \"{v1}\"? Its profile directory {v2} is deleted too and the sign-in is lost.",
  "已删除「{v1}」。": "\"{v1}\" deleted.",
  "{v1} 个号 · 各自独立的登录态，会话里每个平台只绑一个":
    "{v1} accounts · separate sign-ins, one per platform in a session",
  "{v1} 个号": "{v1} accounts",
  "端口 {v1}": "port {v1}",
  "profile 已就绪": "profile ready",
  "profile 目录不存在": "profile directory missing",
  "绑定 {v1} 个会话": "bound to {v1} sessions",
  "未绑定会话": "no session bound",
  "上次打开 {v1}": "opened {v1}",
  "切到窗口": "Focus window",
  "已打开": "Running",
  "待打开": "Ready",
  "未初始化": "Not initialized",
  "已关闭「{v1}」的浏览器。": "Closed the browser for \"{v1}\".",
  "解除本会话绑定": "Unbind from session",
  "绑定到本会话": "Bind to session",
  "本会话只用这个": "Use only this in session",
  "「{v1}」这个会话绑了 {v2} 个账号，每个平台最多一个；绑定只影响选择，登录态始终按账号自己的 profile 保存。":
    "\"{v1}\" has {v2} accounts bound, at most one per platform; binding only affects which one gets picked, sign-ins always live in each account's own profile.",
  "绑定会话只影响「这次该用哪个号」的选择；一个会话可以绑多个平台，但每个平台只绑一个号。":
    "Binding only picks which account gets used: a session can span several platforms but keeps one account per platform.",

  // 登录态检查：卡片上的徽标、收件箱式的一句话结论，以及两个检查按钮
  "检查登录态": "Check sign-in",
  "检查已打开的号": "Check open accounts",
  "需要重新登录": "Sign-in expired",
  "还没检查登录态": "Sign-in not checked yet",
  "判不出登录态": "Sign-in state unclear",
  "还没检查过登录态": "Never checked",
  "登录态检查于 {v1}": "Sign-in checked {v1}",
  "个已登录": "signed in",
  "个已登录 · {v1} 个掉登录": "signed in · {v1} need a new sign-in",
  "窗口里是「{v1}」": "Window shows \"{v1}\"",
  "账号「{v1}」": "Account \"{v1}\"",
  "「{v1}」这个窗口里是「{v2}」": "Window for \"{v1}\" is signed in as \"{v2}\"",
  "读一下这个窗口里的页面，确认登的还是不是「{v1}」":
    "Read the page in this window to confirm it is still \"{v1}\"",
  "改名为「{v1}」": "Rename to \"{v1}\"",
  "登记名「{v1}」": "registered as \"{v1}\"",
  "平台没给出昵称，这个号登记为「{v1}」":
    "The platform did not expose a nickname; this account is registered as \"{v1}\"",
  "保存名字": "Save name",
  "改个名字": "Give it a name",
  "新名字不能为空。": "The new name cannot be empty.",
  "起一个一眼能认出是谁的名字": "A name you will recognise at a glance",
  "已改名为「{v1}」：以后不用打开窗口也认得出这个号。":
    "Renamed to \"{v1}\": you can tell which account it is without opening the window.",
  "给这个号起个你自己认得出的名字，下次不用开窗口也分得清":
    "Name this account so you can tell it apart without opening the window",
  "把登记的「{v1}」换成窗口里真真实实登着的「{v2}」，下次不看窗口也能认出它":
    "Replace the registered name \"{v1}\" with the account actually signed in (\"{v2}\") so it is recognisable without opening the window",
  "已把账号名改成「{v1}」：以后不用打开窗口也认得出这个号。":
    "Account renamed to \"{v1}\": you can tell which account it is without opening the window.",
  "这个号现在没开窗口：先点「打开」，登录完再回来检查":
    "No window open for this account: click Open, sign in, then come back to check",
  "读一遍每个开着的窗口，回答「登的还是不是这个号」；结论会存下来，重启后仍在。":
    "Read every open window and answer \"is it still this account\"; the result is saved and survives a restart.",
  "现在没有开着的账号窗口：先点「打开」，再回来检查登录态。":
    "No account window is open: click Open first, then come back to check the sign-in.",
  "现在没有打开着的账号窗口，先点「打开」，再检查登录态。":
    "No account window is open right now; click Open first, then check the sign-in.",
  "检查了 {v1} 个开着的窗口：": "Checked {v1} open windows: ",
  "{v1} 个已登录": "{v1} signed in",
  "{v1} 个需要重新登录": "{v1} need a new sign-in",
  "{v1} 个判断不出": "{v1} undecided",
  "端口被别的窗口占着": "Port held by another window",
  "别的会话正在用": "Another session is driving it",
  "「{v1}」正在另一个会话里操作这个账号的窗口，同时用会互相打断。等它做完，或者点这里接管。":
    "\"{v1}\" is driving this account's window from another session; operating it from both at once interrupts both. Wait, or click here to take over.",
  "已接管「{v1}」的窗口。": "Took over the window for \"{v1}\".",
  "认领这个窗口": "Adopt this window",
  "已把端口 {v1} 上的窗口认定为「{v2}」。下次打开会直接复用这个窗口。":
    "Adopted the window on port {v1} as \"{v2}\". The next open reuses it directly.",
  "本会话的{v1}已定为「{v2}」。": "This session now uses \"{v2}\" for {v1}.",
  "这次用哪个账号": "Which account to use",
  "本会话还留着 {v1} 个{v2}账号，这次用哪个？":
    "This session still has {v1} {v2} accounts (left over). Which one should be used?",
  "管理账号": "Manage accounts",
  "会话账号": "Session accounts",
  "每个会话在每个平台只用一个账号 · 登录态存在各自的目录里":
    "One account per platform per session · each login lives in its own directory",
  "选择会话后，这里会列出本会话用到的账号。":
    "After you pick a session, the accounts it uses are listed here.",
  "载入账号…": "Loading accounts…",
  "本会话还没有绑定账号": "No account is bound to this session yet",
  "在「账号」页登录一次后绑定到这里；一个会话在每个平台只留一个号。":
    "Sign in once on the Accounts page and bind it here; a session keeps one account per platform.",
  "本会话还没有绑定账号，去「账号」页登记并登录一个。":
    "No account is bound to this session. Register and sign in to one on the Accounts page.",
  "从左侧选择一个账号查看详情。": "Pick an account on the left to see its details.",
  "账号信息": "Account",
  "登录态": "Login",
  "上次检测": "Last checked",
  "绑定会话": "Sessions",
  "登录态目录": "Login profile directory",
  "发现 {v1} 个未登记的登录态目录": "Found {v1} login profile directories that are not registered yet",
  "这些目录里已经有一份登录态（比如以前手工起的浏览器），导入后不用重新扫码":
    "These directories already hold a login, for example from a browser you started manually; importing one means no second sign-in.",
  "平台未知": "Platform unknown",
  "未登记": "Not registered",
  "来源 {v1}": "Source: {v1}",
  "最后写入 {v1}": "Last written {v1}",
  "导入并绑定本会话": "Import and bind to this session",
  "导入这个账号": "Import this account",
  "这个目录里的登录态是哪个平台？填名字或 slug，比如 小红书 / xiaohongshu":
    "Which platform does this login belong to? Enter a name or slug, e.g. xiaohongshu",
  "已导入「{v1}」{v2}，登录态直接从原目录继承，不用重新扫码。":
    "Imported \"{v1}\"{v2}; the login is inherited from that directory, no second sign-in needed.",
  "并绑定到本会话": " and bound it to this session",
  "已导入「{v1}」。": "Imported \"{v1}\".",
  "导入后没在账号库里找到这份目录，请在「账号」页确认。":
    "After importing, that directory was not found in the account list; please check the Accounts page.",
  "另有 {v1} 个目录里也有登录态，但从名字看不出是哪个平台：到「账号」页导入时可以手动填。":
    "Another {v1} directories also hold a login, but their names do not tell which platform: import them on the Accounts page and fill the platform in by hand.",
  "含登录凭据": "Has stored login",
  "未见登录凭据": "No stored login found",
  "账号库里已有 {v1} 个账号没绑到本会话": "{v1} account(s) in the account library are not bound to this session",
  "已绑在 {v1} 个其他会话": "bound to {v1} other session(s)",
  "还没绑定到任何会话": "not bound to any session yet",
  "登录态只存在这份目录里，与别的账号不共享；关掉窗口也不会丢。":
    "The login lives only in this directory, is not shared with other accounts, and survives closing the window.",
  "已登录": "Signed in",
  "登录态已失效": "Login expired",
  "登录态未知": "Login unknown",
  "打开浏览器": "Open browser",
  "接管并打开": "Take over and open",
  "解除绑定": "Unbind",
  "本会话的{v1}改用「{v2}」，旧号「{v3}」已解绑。":
    "This session now uses \"{v2}\" for {v1}; the previous one \"{v3}\" was unbound.",
  "已打开「{v1}」，并绑定到本会话。": "Opened \"{v1}\" and bound it to this session.",
  "「{v1}」已与本会话解除绑定。": "\"{v1}\" is no longer bound to this session.",
  "本会话的浏览器账号": "Browser accounts for this session",
  "{v1} 已跳过": "Skipped {v1}",
  "上一次到点没执行，已跳过": "The last run was due while Pilot was offline and was skipped",
  "周期": "Frequency",
  "cron": "cron",
  "cron 表达式不合法": "Invalid cron expression",
  "自定义 cron": "Custom cron",
  "每隔几分钟": "Every few minutes",
  "每小时": "Hourly",
  "每隔几小时": "Every few hours",
  "工作日": "Weekdays",
  "每周": "Weekly",
  "每月": "Monthly",
  "周一": "Monday",
  "周二": "Tuesday",
  "周三": "Wednesday",
  "周四": "Thursday",
  "周五": "Friday",
  "周六": "Saturday",
  "周日": "Sunday",
  "{v1} 分钟后执行一次": "Runs once in {v1} minutes",
  "（从 {v1} 起）": " (from {v1})",
  "每": "Every ",
  "每小时第": "At minute",
  "分钟": "past the hour",
  "小时": "hour",
  "星期几": "Day of week",
  "号": "Day of month",
  "从哪天起（可留空）": "Starts on (optional)",
  "错过太久的定时任务不补跑": "Do not catch up on missed scheduled runs",
  "关机或睡眠错过的那次（晚于预定时间 5 分钟以上）直接跳过，只记一条「已跳过」。关闭时开机后补跑一次，例如夜里没开机，第二天一早把「每天 9:00」那次补上。":
    "A run missed while the computer was off or asleep (more than 5 minutes late) is skipped and only logged as skipped. With it off, the run happens once on the next launch, for example a daily 9:00 run that was missed overnight fires the next morning.",
  "保留最近 {v1} 版，按打开这一页时记录的文本比对。":
    "Keep the last {v1} versions; each is compared against the text recorded when this page was opened.",
  "本条目最早记录于 {v1}。": "This entry was first recorded on {v1}.",
  "还没有历史版本：下一次打开这一页时会把当前文本记成第一版。":
    "No history yet: the next time this page opens, the current text becomes version one.",
  "左侧选一条提示词查看。": "Pick a prompt on the left.",
  "共 {v1} 条，其中 {v2} 条能在这里看到定稿全文。":
    "{v1} prompts in total; the final text is visible here for {v2} of them.",
  "提示词": "Prompts",
  "所有节点与功能发给模型的提示词都在这里：当前文本、触发条件、源码位置和变更历史。":
    "Every prompt sent to the model by any node or feature is listed here: current text, trigger, source location and change history.",
  "固定文本": "Fixed text",
  "按输入拼装": "Built from inputs",
  "运行时注入": "Injected at runtime",
  "搜索标题、触发条件或文本": "Search title, trigger or text",
  "搜索提示词": "Search prompts",
  "重新读取": "Reload",
  "提示词列表": "Prompt list",
  "没有匹配的提示词。": "No prompt matches that search.",
  "触发条件": "Trigger",
  "源码位置": "Source location",
  "注入的上下文": "Context injected",
  "为什么没有固定全文": "Why there is no fixed text",
  "历史版本 {v1}": "Version from {v1}",
  "当前文本": "Current text",
  "回到当前文本": "Back to current text",
  "变更历史": "Change history",
  "新增 {v1} 行，删除 {v2} 行": "{v1} lines added, {v2} removed",
  "这段文本直接取自源码常量：想改它，改源码位置那一处，改完再刷新这里。":
    "This text comes straight from the source constant: change it at the source location above, then reload this page.",
  "这条提示词在运行期按上下文拼装，没有一份可复制的定稿全文；上面列的是它会带上哪些上下文。":
    "This prompt is assembled from context at runtime, so there is no final text to copy; the list above shows what it carries.",
  "自循环进化": "Self-evolution loop",
  "在自己电脑上跑一轮：隔离候选 → 闸门 → 合并 → 发布，随时可退":
    "Run one round on your own machine: isolated candidate → gate → merge → release, revertible at any time",
  "已把改动挪进暂存，跑完后在这里点「恢复暂存的改动」就能拿回来。":
    "Changes were moved into the stash; click \"Restore stashed changes\" here afterwards to get them back.",
  "已把改动挪进暂存，跑完后点「恢复暂存的改动」就能拿回来。":
    "Changes were moved into the stash; click \"Restore stashed changes\" below to get them back.",
  "已开始：正在搜集素材、排提案并隔离候选，进度会在这里一步步往前走。":
    "Started: collecting material, lining up proposals and isolating a candidate; the progress nodes advance here as each step finishes.",
  "发布这次升级？\n\n主工作区有未提交改动：会先把它们挪进 git stash，再合并进主分支并打包上传安装包，几分钟到十几分钟。发完在这里点「恢复暂存的改动」就能拿回来。":
    "Release this upgrade?\n\nThe main worktree has uncommitted changes: they are moved into git stash first, then the candidate is merged into the main branch and the installer is built and uploaded, taking minutes to a quarter of an hour. Click \"Restore stashed changes\" here afterwards to get them back.",
  "发布这次升级？\n\n会把这个候选合进主分支，然后打包并上传安装包，几分钟到十几分钟。发布后版本号 +1，用版本对照里的「回退」能撤。":
    "Release this upgrade?\n\nThis merges the candidate into the main branch, then builds and uploads the installer, taking minutes to a quarter of an hour. The version goes up by one, and \"Revert\" in the version history undoes it.",
  "已合进主分支并开始打包发布，进度看上面的输出。":
    "Merged into the main branch; packaging and releasing now, watch the output above.",
  "放弃这次升级？\n\n会删掉这一轮的候选工作树和 pilot-日期 分支，改动不会进入主分支，也不会发布。":
    "Drop this upgrade?\n\nThis deletes this round's candidate worktree and its pilot-<date> branch; the change never reaches the main branch and is never released.",
  "已放弃这一轮升级。": "This round of upgrades was dropped.",
  "这一轮的进度": "This round's progress",
  "提案素材来源": "Where the proposal material came from",
  "改动落在分支 {v1}：不发布也不会丢，随时能看。":
    "The change lives on branch {v1}: it is kept and readable even if you never release it.",
  "这行是老记录，没有候选 id，只能在电脑上回退。":
    "This row predates candidate ids, so it can only be reverted on the computer.",
  "回退到 {v1} 之前？\n\n会撤掉版本 {v1} 对应的那一次合并，之后的版本号 +1 重发才能真正换回。":
    "Revert back to before {v1}?\n\nThis undoes the merge behind {v1}; a following release with the version bumped by one is what actually moves clients back.",
  "已回退版本 {v1} 的合并。": "The merge behind {v1} was reverted.",
  "源码已就绪，正在装题库要用的依赖，装好前跑题库会失败。":
    "The source tree is ready but the benchmark dependencies are still installing; benchmarks fail until that finishes.",
  "自升级循环": "Self-upgrade loop",
  "观察 → 工单 → 隔离候选 → 闸门 → 合并 → 发布。循环在你这台电脑上跑，这里只按按钮和看结果。":
    "Observe → ticket → isolated candidate → gate → merge → release. The loop runs on your computer; here you only press buttons and read results.",
  "开始": "Start",
  "只有三个按钮：「开始」自己跑完收集素材 → 排提案 → 隔离候选 → 写改动 → 判定优劣；跑完给你发邮件，候选落在 pilot-日期 分支上随时可看；「发布」合并提交并打包发布，「取消」放弃这一轮。阈值、题库大小、样本数都由 Pilot 自己定，你不用管。":
    "There are only three buttons: Start runs the whole chain by itself (collect material → line up proposals → isolate a candidate → write the change → judge it) and then emails you; the candidate stays on a pilot-<date> branch you can read any time. Release merges, commits and publishes; Cancel drops this round. Pilot decides thresholds, task-set size and sample counts on its own.",
  "这台电脑还没有自升级源码，已自动开始准备（第一次要几分钟）。准备好后按钮会自己变可用，不用去电脑敲命令。":
    "This computer has no self-upgrade source yet and preparation has started automatically (a few minutes the first time). The buttons become usable on their own; no commands to type.",
  "正在跑：{v1}": "Running: {v1}",
  "还没有输出…": "No output yet…",
  "可以去做别的，跑完候选会自己出现在列表里。":
    "Go do something else; the candidate shows up in the list when it finishes.",
  "上一次：{v1}": "Last run: {v1}",
  "成功": "Succeeded",
  "退出码 {v1}": "Exit code {v1}",
  "电脑上的主工作区有未提交改动，合并与发布会被挡下（会把它们混进同一个提交）。在这里就能处理：先把改动挪开，再合并。":
    "The main worktree on your computer has uncommitted changes, which blocks merging and releasing (they would land in the same commit). You can handle it here: move the changes aside, then merge.",
  "暂存起来": "Stash them",
  "把主工作区的未提交改动收成一个普通提交？\n\n提交消息以 pilot: 开头，之后合并与发布就不会再被挡。":
    "Commit the worktree's uncommitted changes as one ordinary commit?\n\nThe message starts with pilot:, and merging and releasing stop being blocked.",
  "已把这批改动收成一个提交。": "These changes were committed as one commit.",
  "收成一个提交": "Commit as one",
  "「暂存起来」不会丢东西：合并或发布跑完后点下面的「恢复暂存的改动」，改动就回到原样。":
    "\"Stash them\" loses nothing: after the merge or release finishes, click \"Restore stashed changes\" below and the changes come back.",
  "主工作区压着 {v1} 份暂存（合并前挪开的改动）。":
    "The main worktree holds {v1} stash entries (changes moved aside before merging).",
  "把之前挪开的改动放回主工作区？\n\n若与合并后的代码冲突，改动仍留在暂存里，不会丢。":
    "Put the changes you moved aside back into the main worktree?\n\nIf they conflict with the merged code, they stay in the stash instead of being lost.",
  "已把暂存的改动放回主工作区。": "The stashed changes are back in the main worktree.",
  "恢复暂存的改动": "Restore stashed changes",
  "候选": "Candidates",
  "按钮能否点由脚本的迁移表决定，不可用时下面会说明还缺哪一步。":
    "The script's transition table decides which buttons are usable; when one is not, the row says what step is still missing.",
  "还没有候选。点「开始一轮」，脚本会按信号表自己挑一个靶子。":
    "No candidates yet. Click \"Start a round\" and the script picks a target from its signal table.",
  "代码层": "Code layer",
  "规则层": "Rule layer",
  "已判比现在强": "Judged better than now",
  "没分出高低": "No clear winner",
  "（健康未验）": " (health unverified)",
  "不走题库": "No benchmark",
  "拦截": "Blocked",
  "改进素材来源": "Where the material came from",
  "与现有版本对比": "Compared with the current version",
  "通用题通过率": "General task pass rate",
  "持平": "no change",
  "由败转胜：": "Failing → passing: ",
  "由胜转败：": "Passing → failing: ",
  "针对性题（只对本改动有效）": "Specific tasks (only this change counts)",
  "证明改动生效": "Proof the change works",
  "{v1}/{v2} 通过，其中 {v3} 道在旧代码上不成立":
    "{v1}/{v2} pass, {v3} of them fail on the old code",
  "未过：": "Still failing: ",
  "预期效果：": "Expected effect: ",
  "发布": "Release",
  "这一轮没分出高低，还没有加题再判：点「开始」会接着跑一次，结果写在这里。":
    "No clear winner this round, and no extra tasks have run yet: pressing Start continues it once, and the result lands here.",
  "加题再判没跑成，原因见下；修好后点「开始」会再试一次。":
    "Judging with extra tasks did not run, see the reason below; pressing Start retries once it is fixed.",
  "已加题再判一次，仍是平手。": "Extra tasks ran again; still a tie.",
  "正在加题再判（要跑几十次真模型），跑完会把结果写在这里。":
    "Judging again with extra tasks (dozens of real model runs); the result lands here when it finishes.",
  "加题还没跑完（原因见下），不算平手；清掉拦点后再跑一次会接着加题。":
    "The extra-task run did not finish (reason below), so this is not a tie; run it again after clearing the blocker and it continues from here.",
  "上次加题跑到一半被打断了（进程已不在），不算平手；点「开始」会接着跑这一级，已跑完的那棵树会复用。":
    "The last extra-task run was interrupted (the process is gone), so this is not a tie; pressing Start resumes this rung and reuses the tree that already finished.",
  "{v1} × {v2}：{v3}": "{v1} x {v2}: {v3}",
  "已判比现在强且健康已验证：点上面的「发布」会把它带到主分支并打包发布。":
    "Judged better than now with health verified: clicking Release above puts it on the main branch and publishes it.",
  "还没有判高低，等这一轮自己跑完就会填上。":
    "Not judged yet; this round fills it in when it finishes.",
  "候选树还没有改动，等「开始」这一链自己走到写改动。":
    "The candidate worktree has no change yet; the Start chain writes it on its own.",
  "放弃这个候选": "Drop this candidate",
  "版本对照": "Version history",
  "每次确认发布后自动留一行。想退回哪个版本，点那一行的「回退」。":
    "One row is added automatically after each confirmed release. To go back to a version, click \"Revert\" on its row.",
  "还没有发布过改进版本。确认发布后这里会出现第一行。":
    "No improved version has been released yet. The first row appears after you confirm a release.",
  "通用题": "General tasks",
  "特异性题": "Specific tasks",
  "还没有定位到自升级源码目录。": "The self-upgrade source directory has not been located yet.",
  "用户画像": "User profile",
  "用户画像已更新。": "User profile updated.",
  "记的是「你习惯怎么被回应」：换工作区、换会话都保留，并按优先级挑一部分放进每次运行的系统提示。这个仓库里的事请写进项目记忆。":
    "Records how you like to be answered: it survives workspace and session changes, and a ranked subset goes into every system prompt. Facts about this repository belong in project memory.",
  "偏好条目": "Preference entries",
  "累计运行": "Total runs",
  "用过的工作区": "Workspaces used",
  "启用用户画像": "Enable the user profile",
  "每轮从你的原话里抽取长期偏好，最多注入 {v1} 条。":
    "Long-term preferences are extracted from what you say each run; up to {v1} are injected.",
  "已关闭：不再学习、不再注入，已有条目保留。":
    "Off: nothing is learned or injected; existing entries are kept.",
  "正在读取你的画像…": "Loading your profile…",
  "画像暂时读不出来，见下方提示；已有条目不会丢。":
    "The profile could not be loaded; see the message below. Existing entries are safe.",
  "边界": "Boundaries",
  "称呼": "Address",
  "风格": "Style",
  "习惯": "Habits",
  "工具栈": "Tool stack",
  "目标": "Goals",
  "长期禁止或必须遵守的事": "Things always forbidden or always required",
  "回答用什么语言": "Which language answers use",
  "怎么称呼你、你做什么": "How to address you and what you do",
  "篇幅与语气": "Length and tone",
  "做事顺序与习惯": "Order of work and habits",
  "常用的工具与平台": "Tools and platforms you use",
  "长期在推进的事": "What you are working toward",
  "你原话": "Your words",
  "用一句话写下你的长期偏好，例如：结论先说，不要先铺陈过程。":
    "Write one long-term preference, e.g. lead with the conclusion instead of building up to it.",
  "这一条会归入「{v1}」· 最多 {v2} 字 · 写具体的做法，不写密钥与密码":
    "This entry goes under \"{v1}\" · up to {v2} characters · describe the practice, never keys or passwords",
  "加入画像": "Add to profile",
  "还没有画像条目": "No profile entries yet",
  "你只要在对话里说「以后都用中文回答」「结论先说」，Pilot 就会记下来；也可以在上面的输入框里直接写一条。":
    "Say \"always answer in Chinese\" or \"lead with the conclusion\" in a chat and Pilot records it; you can also type one above.",
  "每次运行按类别与「说过几次」排序注入最多 {v1} 条，整段不超过 {v2} 字符；磁盘最多留 {v3} 条。":
    "Each run injects at most {v1} entries ranked by kind and repetition, capped at {v2} characters; up to {v3} are kept on disk.",
  "说过 {v1} 次": "Said {v1} times",
  "删除这条画像": "Delete this entry",
  "删除这条画像？Pilot 之后不会再据此调整回答。":
    "Delete this entry? Pilot stops adapting to it.",
  "来自：{v1}": "From: {v1}",
  "清空全部条目": "Clear all entries",
  "清空全部画像条目？使用统计会保留。": "Clear every profile entry? Usage statistics are kept.",
  "本机使用习惯": "Local usage habits",
  "还没有足够的运行记录。跑几轮之后这里会显示统计。":
    "Not enough runs yet; statistics appear after a few runs.",
  "统计只用来判断该用哪种语言、回答多长，不作为指令注入。":
    "Statistics only inform language and answer length; they are never injected as instructions.",
  "画像如何生效": "How the profile takes effect",
  "每轮开始前，从你的原话里抽出长期偏好；「以后都…」这类说法优先。":
    "Before each run, long-term preferences are extracted from your own words; phrasings like \"from now on…\" take priority.",
  "同一偏好被反复表达会累加次数，注入时排在前面。":
    "Repeating a preference raises its count and moves it up in the injected list.",
  "按类别与次数排序，最多挑 {v1} 条写进系统提示。":
    "Ranked by kind and repetition; up to {v1} go into the system prompt.",
  "模型也能主动补充：它认为某条属于「这个人」而不是「这个项目」时会自己记录。":
    "The model can add entries too: when it judges something belongs to the person rather than the project, it records it itself.",
  "提示：画像越具体越有用。「短一点」不如「结论先说，过程折叠」；笼统的条目既占预算又难生效。":
    "Tip: specific entries help more. \"Lead with the conclusion, fold the process\" beats \"be shorter\"; vague entries waste budget and rarely land.",
  "打开用户画像": "Open the user profile",

  // 自愈（self-heal）：失败 → 诊断 → 用户确认 → 修复会话 → 结论。
  "自愈": "Self-heal",
  "自愈记录": "Self-heal records",
  "运行失败后的诊断、修复提案与结果；确认后才开修复会话":
    "Diagnosis, fix proposals and outcomes after a failed run; a fix session only starts after you confirm",
  "运行失败后 Pilot 先做诊断，等你点确认才开修复会话去改代码并重跑；每次尝试都记在这里，也可以作为自动优化的素材。":
    "When a run fails, Pilot diagnoses it first and only opens a fix session after you confirm; every attempt is recorded here and can feed auto-optimization.",
  "这一轮失败了，Pilot 已给出修复方案，可在「设置 → 进化 → 自愈记录」里查看和确认。":
    "This run failed. Pilot has a fix plan: open Settings → Evolution → Self-heal records to review and confirm it.",
  "（没有错误信息）": "(no error message)",
  "建议先看：{v1}": "Start with: {v1}",
  "开始修复": "Start fixing",
  "忽略": "Ignore",
  "最近自愈": "Recent self-heals",
  "有 {v1} 条提案在等你确认。": "{v1} proposals are waiting for your confirmation.",
  "最多保留 30 条；同一句错误 10 分钟内不重复打扰。":
    "Keeps the latest 30; the same error is not raised again within 10 minutes.",
  "共 {v1} 条：待确认 {v2}、已修好 {v3}、没修好 {v4}、已忽略 {v5}。":
    "{v1} records: {v2} pending, {v3} healed, {v4} not fixed, {v5} ignored.",
  "修复成功率 {v1}%。": "Repair success rate {v1}%.",
  "已提过 {v1} 次": "Reported {v1} times",
  "首见 {v1}": "First seen {v1}",
  "同一个失败出现了 {v1} 次：{v2}": "The same failure appeared {v1} times: {v2}",
  "还没有自愈记录。运行失败并且判定可修时，这里会出现提案。":
    "No self-heal records yet. When a run fails and looks fixable, a proposal shows up here.",
  "结论：{v1}": "Outcome: {v1}",
  "已尝试 {v1} 次": "Attempted {v1} times",
  "打开修复会话": "Open fix session",
  "读取 {v1} 的会话失败：{v2}": "Could not read {v1}'s sessions: {v2}",
  "已连上 {v1}": "Connected to {v1}",
  "连接 {v1} 失败：{v2}": "Could not connect to {v1}: {v2}",
  "远程电脑": "remote computer",
  "断开失败：{v1}": "Could not disconnect: {v1}",
  "移除「{v1}」？这条记录与密钥会从本机删掉，再连接需要在对方电脑上重新生成接入码。":
    "Remove “{v1}”? Its record and keys are deleted from this computer; reconnecting needs a new access code from that computer.",
  "已移除远程电脑 {v1}": "Removed {v1}",
  "移除失败：{v1}": "Could not remove: {v1}",
  "已接入 {v1}。点它的组头插头按钮建立连接。":
    "Added {v1}. Click the plug on its group header to connect.",
  "连接失败": "Connection failed",
  "远程会话": "Remote session",
  "返回本机会话": "Back to local sessions",
  "断开": "Disconnect",
  "还没有连上 {v1}，连上之后才能读取对方的会话。":
    "Not connected to {v1} yet; its sessions appear after you connect.",
  "正在读取远程会话…": "Reading the remote session…",
  "这条会话还没有内容，在下面输入第一句。":
    "This session is empty. Type the first message below.",
  "在 {v1} 上继续这条任务…": "Continue this task on {v1}…",
  "连接断开后不能发送消息": "You cannot send messages while disconnected",
  "停止远程执行": "Stop the remote run",
  "在 {v1} 上执行，本机只显示结果。":
    "Runs on {v1}; this computer only shows the result.",
  "任务在 {v1}（{v2}）上执行，本机只显示结果。":
    "The task runs on {v1} ({v2}); this computer only shows the result.",
  "连接中": "Connecting",
  "远程执行机": "Remote computers",
  "展开远程执行机会话": "Expand remote execution sessions",
  "收起远程执行机会话": "Collapse remote execution sessions",
  "{count} 台远程执行机，{sessions} 条远程会话":
    "{count} remote computers, {sessions} remote sessions",
  "{online}/{count} 台在线 · {sessions} 会话":
    "{online}/{count} online · {sessions} sessions",
  "接入远程电脑": "Add a remote computer",
  "断开 {v1}": "Disconnect {v1}",
  "连接 {v1}": "Connect {v1}",
  "连接": "Connect",
  "移除这台远程电脑": "Remove this remote computer",
  "开启反控（允许对方控制本机）": "Turn on reverse control (let the other computer control this one)",
  "关闭反控（对方不能再控制本机）": "Turn off reverse control (the other computer can no longer control this one)",
  "已开启反控：{v1} 可以控制本机": "Reverse control is on: {v1} can now control this computer",
  "已关闭反控：{v1} 不能再控制本机": "Reverse control is off: {v1} can no longer control this computer",
  "反控开关失败（{v1}）：{v2}": "Could not change reverse control for {v1}: {v2}",
  "未连接。点组头的插头按钮连上后才会显示对方的会话。":
    "Not connected. Click the plug on the group header; the other computer's sessions appear after that.",
  "这台电脑上还没有会话。": "No sessions on that computer yet.",
  "在这台远程电脑上执行": "Runs on this remote computer",
  "远程": "Remote",
  "接入后，这里的会话列表会多出一组远程电脑：任务在对方电脑上执行，本机只负责显示和输入。":
    "After pairing, this session list gains a remote-computer group: the task runs on that computer while this one only shows and types.",
  "在要执行任务的那台电脑上打开 Pilot，点顶栏的设备互联按钮。":
    "Open Pilot on the computer that should run the task and click the device link button in the top bar.",
  "复制其中的接入码（以 pilot://pair# 开头）。":
    "Copy the access code there (it starts with pilot://pair#).",
  "粘贴到下面，然后在对方电脑上确认这次接入。":
    "Paste it below, then confirm this pairing on that computer.",
  "凭据只保存在这台电脑上，并且加密存放；随时可以移除。":
    "The credentials stay on this computer, encrypted; you can remove them at any time.",
  "正在配对…": "Pairing…",
  "接入": "Add",
  "对方电脑": "Other computer",
  "粘接入码": "Paste a code",
  "在对方电脑上打开 Pilot 的「设备互联」，点「唯一码直连」看它的 9 位唯一码和当前密码。":
    "On the other computer, open Device link in Pilot and click Direct link by code to see its 9-digit code and current password.",
  "密码每 5 分钟自动更换，过期就重新看一遍对方屏幕上显示的当前密码。":
    "The password changes every 5 minutes; if it expired, read the current one on that screen again.",
  "输入后点接入；对方无需再点确认，凭据之后可以随时移除。":
    "Enter both and click Add; nobody there needs to confirm, and you can remove the credentials later.",
  "9 位唯一码": "9-digit unique code",
  "6 位动态密码": "6-character dynamic password",
  "动态密码": "Dynamic password",
  "命令行节点": "Command-line node",
  "让对方控制本机": "Let another computer control this",
  "「{v1}」已登记为远程节点。": "{v1} is now enrolled as a remote node.",
  "本机已登记给「{v1}」，它可以在远程电脑里连上这台机器。":
    "This machine is enrolled to {v1}; it can connect to this machine from Remote computers.",
  "点下面的「生成登记码」，把命令复制到那台机器上执行（需要能访问同一个中继）。":
    "Click Generate enroll code below and run that command on the other machine (it must reach the same relay).",
  "被控端会连回本机提交登记，这里出现一条待批准请求。":
    "The controlled machine connects back and files an enrollment request, which shows up here for approval.",
  "批准后本机反连它完成配对，之后它一直等你的指令，不需要人在它前面点确认。":
    "After you approve, this machine connects back to finish pairing; from then on it waits for your commands with nobody needed at its keyboard.",
  "「{v1}」已登记，可以在侧栏的远程电脑里连上它了。":
    "{v1} is enrolled; you can connect to it from Remote computers in the sidebar.",
  "桌面端": "Desktop",
  "来源：{v1} · 发起于 {v2}": "From: {v1} · started at {v2}",
  "批准并接入": "Approve and connect",
  "登记码 {v1} 分钟内有效，只能用于登记一次。":
    "The enroll code is valid for {v1} minutes and works once.",
  " 当前只能局域网直连：控制和我都在同一网络时才能登记。":
    " Only direct LAN works for now: both machines must be on the same network to enroll.",
  "正在生成…": "Generating…",
  "生成登记码": "Generate enroll code",
  "在要控制这台电脑的那台 Pilot 上打开「接入远程电脑」→「命令行节点」，点「生成登记码」。":
    "On the Pilot that should control this machine, open Add a remote computer → Command-line node and click Generate enroll code.",
  "把登记码（以 pilot://pair# 开头）粘到下面：本机把控制权交给对方。":
    "Paste the enroll code (it starts with pilot://pair#) below: this machine hands control to the other one.",
  "对方点批准后本机就登记完成，不需要这边再确认；随时可以断开或在连接设置里停用。":
    "Once the other side approves, enrollment completes with no confirmation here; you can disconnect or disable it in connection settings at any time.",
  "已交给「{v1}」控制，可以在对方电脑的远程列表里看到本机。":
    "Control handed to {v1}; this machine now appears in that computer's remote list.",
  "已提交，正在等对方批准（最多十分钟）；关掉这个弹框就取消这次等待。":
    "Submitted and waiting for approval (up to ten minutes); closing this dialog cancels the wait.",
  "取消等待": "Cancel waiting",
  "等待批准…": "Waiting for approval…",
  "请求登记": "Request enrollment",
  "登记同样是一次批准：没人点批准，被控端十分钟后自己放弃。":
    "Enrollment is an approval too: with nobody approving, the controlled side gives up after ten minutes.",
  "批准之前对方执行不了任何指令；登记成功后可在对方的远程列表里移除。":
    "Nothing runs on the other side before approval; after enrollment you can remove it from that computer's remote list.",
  // 收藏（favorites）：文件预览右上角星标，收藏页集中查看。
  "收藏": "Favorites",
  "收藏这个文件": "Favorite this file",
  "已加入收藏": "Added to favorites",
  "取消收藏": "Remove from favorites",
  "已取消收藏": "Removed from favorites",
  "收藏的文件": "Favorite files",
  "收藏列表": "Favorite list",
  "{v1} 个文件 · 在文件预览右上角点星标即加入":
    "{v1} file(s). Click the star at the top right of a file preview to add one.",
  "还没有收藏的文件。": "No favorite files yet.",
  "在文件预览右上角点星标，就能把它收进这里，之后随时打开。":
    "Click the star in the top-right of a file preview to keep it here and reopen it any time.",
  "打不开这个文件：{v1}": "Could not open this file: {v1}",
  "用系统默认浏览器打开这个文件：脚本、外部接口和模块在这层沙箱里不工作":
    "Open this file in the system browser: scripts, external requests and modules do not work inside this sandbox",
  "选一个收藏的文件查看内容": "Pick a favorite file to see its content",
  "收藏的文件：在文件预览里点星标即可收藏，随时回来快速查看":
    "Favorite files: star a file in the preview to keep it here for quick access",
  // 默认工作区（default workspace）：换位置、迁移、每个任务一个文件夹。
  "选择文件夹开始": "Choose a folder to start",
  "文件就存在这个目录里": "Files live in this directory",
  "选择默认工作区的新位置（现有文件会先复制过去）":
    "Choose a new location for the default workspace (existing files are copied over first)",
  "已迁移到 {v1}，旧目录保留在磁盘上。":
    "Moved to {v1}; the old directory is kept on disk.",
  "点「新建任务」时文件就落在默认工作区里。没设过默认位置时，系统用 Pilot 自己的「文档 / Pilot」，不会拿你添加的某个项目当默认——用哪个项目由你决定，不由添加顺序决定。换位置是先把现有内容复制过去、文件数校对一致后才切换，旧目录保留在磁盘上。":
    "New tasks keep their files in the default workspace. If you never picked one, the system uses Pilot's own Documents / Pilot — it never substitutes one of your added projects, because which project is the default is your call, not the order they were added in. Changing the location copies the existing content over, checks that the file count matches, and only then switches; the old directory stays on disk.",
  "选择默认工作区": "Choose the default workspace",
  "选择位置…": "Choose location…",
  "默认工作区位置": "Default workspace location",
  "Pilot 会在这个目录里读写文件；换成你自己的项目目录也可以。":
    "Pilot reads and writes files in this directory; pointing it at your own project directory works too.",
  "未设置": "Not set",
  "更换位置…": "Change location…",
  "或者直接从已有工作区里选": "Or pick one of your existing workspaces below",
  "之后新建任务会落在 {v1}。": "New tasks will now go to {v1}.",
  "每个任务一个文件夹": "One folder per task",
  "开启后每次新建任务都在默认工作区下建一个 TASK-日期时间 目录，文件、回退点与会话都落在里面，多个任务互不干扰。关着时所有任务共用默认工作区（默认关）。":
    "When on, each new task gets its own TASK-<date-time> directory under the default workspace holding its files, checkpoints and sessions, so tasks never interfere. When off, every task shares the default workspace (off by default).",
  "打开别的本地文件夹作为工作区": "Open another local folder as the workspace",
  "已把「{v1}」绑定到链接。": "Bound “{v1}” to a link.",
  "已解除「{v1}」的链接绑定。": "Removed the link binding for “{v1}”.",
  "已绑链接": "Link bound",
  "绑定一个网页地址：手机端应用入口与「打开」都直达它":
    "Bind a web address: the phone's app tile and “Open” here both go straight to it",
  "改链接": "Change link",
  "绑链接": "Bind link",
  "绑定链接": "Bind a link",
  "填一个 http(s) 地址，手机端应用入口与这里的「打开」都直达它；清空就回到本地页面。":
    "Enter an http(s) address: the phone's app tile and “Open” here both go straight to it. Clear it to fall back to the local page.",
  "链接地址": "Link address",
  "只有 http 与 https 能绑：app.json 可能从别处导入，不能让它指向本机文件。":
    "Only http and https can be bound: app.json may be imported from elsewhere, so it must never point at a local file.",
  "文件变化": "File change",
  "文件变化时": "When a file changes",
  "{v1} 一有改动就执行": "Runs whenever {v1} changes",
  "{v1} 一有改动就执行一次": "Runs once whenever {v1} changes",
  "监听路径": "Watch path",
  "变化后等": "Wait after change",
  "秒": "sec",
  "填一个工作区内的路径，例如 src 或 README.md":
    "Enter a path inside the workspace, for example src or README.md",
  "按类型筛选": "Filter by type",
  "读取": "Read",
  "检索": "Search",
  "Git": "Git",
  "联网": "Network",
  "截图": "Screenshot",
  "界面": "Interface",
  "委派": "Delegated",
  "自省": "Reflection",
  "其它": "Other",
  // 专员面板与工作台（左下角「专员」入口 + 会话顶栏的工作台标识）。
  "这条会话是「{v1}」的工作台，点一下打开专员面板":
    "This session is the desk of {v1}. Click to open the specialists panel",
  "专员": "Specialist",
  "专员：每个专员一份职责记录和一条独立的工作台会话":
    "Specialists: each keeps a role record and its own desk session",
  "场景": "Scenario",
  "产品": "Product",
  "全能": "Generalist",
  "全能（无固定归属，像你本人一样调用全部资源）":
    "Generalist (no fixed home; call on every resource the way you would)",
  "未锚定 · 全能员工": "Unanchored · generalist",
  "受托伙伴": "Trusted partner",
  "逐步确认": "Step by step",
  "了解": "Discovery",
  "建设": "Build",
  "增长": "Growth",
  "专员的名称必填（主仓库可留空，留空即无归属的全能员工）":
    "A specialist needs a name (the primary root may stay empty: an unanchored generalist)",
  "专员已更新": "Specialist updated",
  "专员已创建，工作台已就绪，点「进入工作台」就能开始对话":
    "Specialist created. Its desk is ready — press \"Enter desk\" to start talking.",
  "专员已创建；拿不到文档目录，先在应用里打开一个工作区，再点「进入工作台」":
    "Specialist created. The documents folder was unavailable, so open a workspace in the app first, then press \"Enter desk\".",
  "删除专员「{v1}」？它的工作台会话会保留，只是不再挂在它名下。":
    "Delete the specialist \"{v1}\"? Its desk session is kept, it just no longer belongs to it.",
  "已删除": "Deleted",
  "已绑定会话": "Session bound",
  "已解绑会话": "Session unbound",
  "专员团队": "Specialist team",
  "还没有专员。建一个，它会有一份职责记录和一个独立的工作台。":
    "No specialists yet. Create one and it gets a role record plus its own desk.",
  "{v1} 个专员 · 每个专员有一条自己的工作台会话，在里面下达任务即可":
    "{v1} specialists · each has its own desk session — hand it work there",
  "新建专员": "New specialist",
  "专员列表": "Specialist list",
  "点右上角「新建专员」，填个名称就行，它会自建一个专属工作区。":
    "Use \"New specialist\" at the top right: a name is enough — it creates a dedicated workspace of its own.",
  "工作台 · {v1}": "Desk · {v1}",
  "还没有工作台": "No desk yet",
  "编辑专员": "Edit specialist",
  "例如：支付专员": "e.g. Payments specialist",
  "产品（管一个仓库/一条产品线）": "Product (owns one repository or product line)",
  "场景（管一类业务场景）": "Scenario (owns one kind of business scenario)",
  "工作方式": "Autonomy",
  "受托伙伴（自主推进，工作台全自动）":
    "Trusted partner (drives itself, desk runs fully automatic)",
  "逐步确认（每一步先问）": "Step by step (asks before each step)",
  "主仓库（可选；留空即自建工作区）": "Primary root (optional; empty means it builds its own workspace)",
  "要接一个已有仓库时才填这里，填绝对路径":
    "Fill this in only to attach an existing repository — use an absolute path",
  "不填 = 为它单独建一个工作区（文档/Pilot/specialists/spec-<id>），不占用你现有的任何工作区":
    "Empty = create a separate workspace for it (Documents/Pilot/specialists/spec-<id>); none of your existing workspaces is used",
  "开放给它的资源（默认全开；关掉的那一路，工具层会直接拒绝）":
    "Resources open to it (all on by default; a resource you switch off is refused at the tool layer)",
  "工具：读写文件、跑命令": "Tools: read and write files, run commands",
  "技能：加载工作区与全局技能": "Skills: load workspace and global skills",
  "MCP：调用已连接的 MCP 服务器": "MCP: call connected MCP servers",
  "定时：给自己排定时任务": "Schedule: queue its own timed tasks",
  "派生：派生下级专员": "Spawn: create subordinate specialists",
  "自省：提出自身行为改进（草稿，等你启用）":
    "Self-improve: propose changes to how it behaves (drafts, you enable them)",
  "工作区：打开别的工作区，在那里开新会话执行":
    "Workspaces: open another workspace and run a session there",
  "远程：把任务派给受控的远程 Pilot": "Remote: hand tasks to a controlled remote Pilot",
  "批量：把一大摊活拆成多批并行推进":
    "Batch: split a big job into batches that run in parallel",
  "派活：把任务交给其他专员（路由与派单）":
    "Delegate: hand tasks to other specialists (routing and dispatch)",
  "记忆：写跨会话的长期记忆与用户偏好":
    "Memory: keep long-term facts and user preferences across sessions",
  "成员仓库（每行一个，可留空）": "Member repositories (one per line, optional)",
  "业务词（逗号分隔；用户说到这些词时优先派给它）":
    "Keywords (comma separated; matching requests go to it first)",
  "支付、发票、对账": "payments, invoices, reconciliation",
  "负责范围": "Scope",
  "在下方「工作区范围」与「远程 Pilot 范围」里选。":
    "Choose below under Workspace scope and Remote Pilot scope.",
  "工作区范围": "Workspace scope",
  "全部工作区（以后新增的也自动授权）": "Every workspace (any you add later is included too)",
  "只勾选的几个（以后新增的需要回来单独勾选）":
    "Only the ones I tick (new ones must be ticked here later)",
  "旧设置：只主仓库与成员仓库（选中上面任一项即放弃这一档）":
    "Old setting: primary and member repositories only (picking either option above drops it)",
  "{v1} 个工作区": "{v1} workspaces",
  "主仓库 + 成员仓库": "Primary + member repositories",
  "远程 Pilot 范围": "Remote Pilot scope",
  "全部远程（以后新配对的也自动授权）":
    "Every remote Pilot (any you pair later is included too)",
  "只勾选的几台（以后新配对的需要回来单独勾选）":
    "Only the ones I tick (newly paired ones must be ticked here later)",
  "全部远程": "Every remote Pilot",
  "{v1} 台远程": "{v1} remote Pilots",
  "常驻节点": "Headless node",
  "桌面版": "Desktop",
  "{v1}（已保存，当前不在列表）": "{v1} (saved, not in the current list)",
  "现在没有可勾的工作区；急着新建可以选「全部」，以后新增的会自动在内。":
    "No workspace to tick yet; pick 'Every workspace' to start one later and have it included automatically.",
  "当前拿不到远程主机列表（宿主没接远程通道），这里只能看到并取消已保存的机器。":
    "The remote host list is unavailable here (this host is not connected to the remote channel), so only saved machines are shown and can be unticked.",
  "还没有配对过远程 Pilot；选「全部」也可以先保存，之后新配对的会自动在内。":
    "No remote Pilot paired yet; you can save with 'Every remote Pilot' and later pairings are included automatically.",
  "目标（每行一条，写成「做什么 | 检查命令」，命令可留空）":
    "Goals (one per line as \"what | check command\", the command is optional)",
  "新订单链路可用 | npm test -- orders": "New order flow works | npm test -- orders",
  "创建": "Create",
  "进入工作台": "Enter desk",
  "准备工作台": "Prepare desk",
  "工作台": "Desk",
  "专员工作台": "Specialist desk",
  "展开专员工作台": "Show specialist desk",
  "拖动调整工作台宽度，方向键微调，双击复位":
    "Drag to resize the specialist desk; arrow keys nudge it, double-click to reset.",
  "这条专员还没有工作台（旧版创建的记录）。点「准备工作台」会在它自己的专属目录开一条常驻会话，之后一直复用这一条。":
    "This specialist has no desk yet (a record from an older version). \"Prepare desk\" starts a standing session in its own dedicated directory and keeps reusing it.",
  "这条工作台落在它的主仓库里。": "This desk works inside its primary root.",
  "这条工作台的目录：{v1}（它自己的专属目录，不和其它工作区混用）":
    "This desk lives in {v1} — its own dedicated directory, never mixed with another workspace.",
  "这条会话按「全部自动」运行：工具调用不再逐次弹授权卡，硬边界（路径、受保护配置、外发）仍然生效。":
    "This session runs fully automatic: tool calls stop asking one by one, while the hard limits on paths, protected config and outbound traffic still apply.",
  "这条会话按「逐步确认」运行：每一步工具调用都会先问你。":
    "This session asks step by step: every tool call waits for your approval.",
  "一个专员一个工作台。把别的已有会话挂给它，或者换一条。":
    "One desk per specialist. Attach an existing session, or swap it for another one.",
  "不绑定任何会话": "No session bound",
  "绑定": "Bind",
  "解绑": "Unbind",
  "当前绑定：{v1}": "Bound to: {v1}",
  "负责什么": "What it owns",
  "主仓库": "Primary root",
  "成员仓库": "Member repositories",
  "业务词": "Keywords",
  "还没写目标。": "No goals yet.",
  "选一个专员看详情，或者新建一个。": "Pick a specialist to see its details, or create one.",
  // 专员资源调度台（SpecialistWorkbench）：范围、负载与并行派单。
  "已启动 {v1} 条任务{v2}": "Started {v1} task(s){v2}",
  "，{v1} 条没发出去": ", {v1} failed to send",
  "已派 {v1} 条，打开会话看进度": "Sent {v1}; open the session to follow progress",
  "已跑完": "Finished",
  "已派发": "Sent",
  "还没有上报负载": "No load reported yet",
  "资源上报已过期": "Load report is stale",
  "运行 {v1} 个 · 排队 {v2} 条{cpu}": "Running {v1} · queued {v2}{cpu}",
  " · CPU {v1}%": " · CPU {v1}%",
  "出错": "Failed",
  "指定 {v1} 个工作区": "{v1} workspaces",
  "{v1} · 工作台": "{v1} · workbench",
  "{v1} 台远程 Pilot 在范围内": "In range: {v1} remote Pilot(s)",
  "进入对话": "Open chat",
  "回到详情": "Back to details",
  "可派活的工作区": "Workspaces you can dispatch to",
  "只列这个专员范围内的。点一行设为任务目标，并行任务就在上面；鼠标停在行上可看完整路径。":
    "Only what is inside this specialist's range. Click a row to set it as the target (parallel tasks sit right above); hover a row to see its full path.",
  "范围里还没有工作区。": "No workspace in range yet.",
  "专员工位（对话不占用）": "Specialist desk (chat stays free)",
  "对话不占用": "chat stays free",
  "远程 Pilot": "Remote Pilot",
  "范围内的机器与它们的资源状态；连接后才能把任务派到对端工作区。":
    "Machines in range and their load. Connect first to dispatch into their workspaces.",
  "先点「连接」，连上之后这里列出对端工作区。":
    "Click Connect first; its workspaces show up here once linked.",
  "范围里还没有远程 Pilot。": "No remote Pilot in range yet.",
  "{v1}（在清单里，但当前连不上）": "{v1} (listed, currently unreachable)",
  "并行任务": "Parallel tasks",
  "每条任务各开一条会话，同时跑；专员的对话会话不接收任务，随时能插话。":
    "One session per task, all running at once; the specialist's chat session takes no work, so you can cut in any time.",
  "对话会话不接任务，随时可以进来插话": "The chat session takes no work, so you can come in any time",
  "把这几条的状态汇总发给专员，让它接着盯、接着汇报":
    "Send a status roll-up of these tasks to the specialist so it keeps watching and reporting",
  "先给这个专员建工作台，才有对话会话可汇报":
    "Set up this specialist's desk first: reporting needs a chat session",
  "汇报中…": "Reporting…",
  "汇报给专员": "Report to specialist",
  "已把 {v1} 条进度汇报给专员": "Reported {v1} task(s) to the specialist",
  "已汇报给 {v1}": "Reported to {v1}",
  "拖动标题栏可移动位置，点一下收起或展开":
    "Drag the title bar to move it; click to collapse or expand",
  "会话 {v1}": "session {v1}",
  "失败：{v1}": "Failed: {v1}",
  "汇总下面 {v1} 条任务，每条一行说清「跑到哪、下一步」；你只负责调度与汇报，不要自己动手执行。":
    "Summarize the {v1} task(s) below, one line each: how far it got and what comes next. You schedule and report only — do not execute the work yourself.",
  "能力": "Capabilities",
  "换目标": "Change target",
  "范围里还没有可派的目标：先给它加一个工作区。":
    "No dispatch target in range yet: add a workspace to this specialist first.",
  "资源": "Resources",
  "没有可用的目标": "No target available",
  "例如：把 orders 的导出拆成后台任务，并补一个回归测试":
    "e.g. move the orders export into a background job and add a regression test",
  "加入队列": "Add to queue",
  "队列是空的：在上面写一句要它做的事，选好目标再加进来。":
    "The queue is empty: write what it should do above, pick a target, then add it.",
  "全部启动": "Start all",
  "清空已完成": "Clear finished",
  "开放的能力": "Open capabilities",
  "这一路都没开。": "None of these are enabled.",
  "专员工位": "Specialist desk",
  "不在当前列表": "not in the current list",
  "{v1} 条会话": "{v1} session(s)",
  "本机 · {v1}": "Local · {v1}",
  "{v1} · {v2}": "{v1} · {v2}",
  "派单失败": "Dispatch failed",
  "任务板": "Task board",
  "运行中 {v1} · 共 {v2}": "{v1} running · {v2} total",
  "运行中 {v1} · 排队 {v2} · 共 {v3}": "{v1} running · {v2} queued · {v3} total",
  "还没有派出去的任务": "No dispatched tasks yet",
  "会话已删除": "Session deleted",
  "会话已丢失": "Session lost",
  "取消派单": "Cancel dispatch",
  "重派": "Dispatch again",
  "删除派单记录": "Delete dispatch record",
  "清理遗留派单": "Clean up leftover dispatches",
  "已停止": "Stopped",
  "远程执行": "Remote run",
  "对话": "Chat",
  "正在安装更新": "Installing update",
  "正在下载更新": "Downloading update",
  "下载在后台继续，顶栏仍显示百分比":
    "The download keeps running in the background; the top bar still shows the percentage",
  "在后台继续下载": "Keep downloading in the background",
  "Pilot 会先退出，把文件交给安装程序；这时窗口消失是正常的。":
    "Pilot quits first and hands the files to the installer, so the window disappearing now is expected.",
  "安装通常需要 10–60 秒，完成后 Pilot 会自动重新打开，请不要手动结束安装程序。":
    "Installation usually takes 10–60 seconds. Pilot reopens by itself when it finishes, so do not end the installer by hand.",
  "下载在后台进行，不影响当前会话；安装前会再问你一次。":
    "The download runs in the background and does not interrupt this session; you will be asked again before installing.",
  "窗口在升级完成前不会关闭：关掉窗口就会连进度一起看不到。可以点「后台继续」把弹框收进顶栏，下载会继续进行。":
    "The window stays open until the update finishes — closing it hides the only progress you have. Use “Continue in background” to fold this dialog into the top bar while the download keeps going.",
  "后台继续": "Continue in background",
  "即将完成": "Almost done",
  "约 {v1} 秒完成": "about {v1}s left",
  "约 {v1} 分 {v2} 秒完成": "about {v1}m {v2}s left",
  "约 {v1} 分完成": "about {v1}m left",
  // 配对记录因闲置被自动清理后的解释（手机连接设置页）
  "已自动移除": "Removed automatically",
  "这些设备连续 7 天没有连接，配对记录已被自动清理；重新扫码即可恢复。":
    "These devices went 7 days without connecting, so their pairing records were cleaned up; scan a new QR code to pair again.",
  "最后一次连接 {v1}": "Last connected {v1}",
  "已于 {v1} 移除": "removed on {v1}",
  "已过 7 天未连接，下次连接时这条记录会被移除":
    "No connection for over 7 days; this pairing will be removed the next time the device connects",
  "{v1} 天后将自动移除": "automatically removed in {v1} day(s)",
  // 专员会话页右栅（左对话 + 右工作台）：余量徽标与收起按钮
  "点一下收起或展开": "Click to collapse or expand",
  "余量 {v1}/{v2}": "{v1}/{v2} free",
  "余量": "Free",
  "在跑": "Running",
  "没有余量": "No free slots",
  "在跑 {v1}，排队 {v2}": "Running {v1}, queued {v2}",
  "本机此刻跑着 {v1} 条会话": "{v1} session(s) running on this machine",
  "收起工作台": "Collapse the workbench",
  // 专员工作台里的「待办」「定时任务」两块
  "文件变化时执行": "Runs when the file changes",
  "它名下 {v1} 条待发送，分布在 {v2} 条会话上；点一行去那条会话里处理。":
    "{v1} unsent on its desk, across {v2} session(s). Click one to handle it there.",
  "这个专员名下还没有待办：在它的会话里交待一句，或让它自己记一条。":
    "No todos on this specialist's desk yet: tell it in its session, or let it jot one down.",
  "还有 {v1} 条没列出，去左上角的待办面板看全部。":
    "{v1} more not listed here; open the todos panel for the full list.",
  "它名下 {v1} 条，按「接下来会自己跑」排序；点一行去那条会话里改时间或停掉。":
    "{v1} on its desk, soonest first. Click one to change its time or disable it there.",
  "这个专员名下还没有定时任务：派给它、或在它的会话里建一条。":
    "No scheduled tasks on this specialist's desk yet: assign one to it, or create one in its session.",
  "还有 {v1} 条没列出，去「定时任务」面板看全部。":
    "{v1} more not listed here; open the scheduled tasks panel for the full list.",
  "上次跑失败": "Last run failed",
  "在任务资源里打开 {path}": "Open {path} in session resources",
  "正在估算导出包大小…": "Estimating export size…",
  "预估导出包大小 约 {v1}": "Estimated export size: about {v1}",
  "{v1} 个文件，未压缩 {v2}": "{v1} files, {v2} uncompressed",
  "；文件数已到上限，实际包会小一些":
    "; file count hit the cap, so the real pack will be smaller",
  "；{v1} 个文件因过大被跳过": "; {v1} oversized files skipped",
  "估计大小失败，点导出后以实际文件为准":
    "Could not estimate the size; the exported file is authoritative",
  "先勾选要导出的内容": "Tick at least one item to export",
  "导出工作区…": "Export workspace…",
  "这个路径不在当前工作区里，文件面板只能在工作区内定位":
    "That path is outside this workspace, so the file panel cannot jump to it.",
  "用手机扫描二维码，在手机上确认后即可连接。":
    "Scan the QR code with your phone and confirm on the phone to connect.",
  "唯一码直连": "Direct link by code",
  "在手机「添加电脑 → 唯一码直连」里输入下面的唯一码和当前密码即可连接，无需在电脑上确认。密码每 5 分钟自动更换。":
    "On the phone, open Add computer → Direct link by code and enter the code and current password below to connect without confirming on the computer. The password rotates every 5 minutes.",
  "唯一码": "Code",
  "复制唯一码": "Copy code",
  "当前密码": "Current password",
  "{v1} 秒后更换": "Changes in {v1}s",
  "正在更新密码…": "Updating password…",
  "复制密码": "Copy password",
  "当前没有配置中继地址：唯一码直连需要手机通过中继访问这台电脑，请在下方选择官方中继或填写自建地址。":
    "No relay address is configured: direct link by code needs the phone to reach this computer through a relay. Pick the official relay below or enter your own address.",
  "远程 Pilot 管理": "Remote Pilot management",
  "多 Pilot 拓扑图": "Multi-Pilot topology",
  "中心是本机：周围是已接入的远程 Pilot、允许反控本机的 Pilot 和已连接的移动端，连线上的箭头标出控制、反向控制与连入本机的方向。":
    "This computer sits in the centre. The nodes around it are the remote Pilots this computer connects to, the Pilots allowed to control it and the connected mobile devices; the arrows show control, reverse control and connections coming in.",
  "移动端": "Mobile device",
  "本机": "This computer",
  "反向控制": "Reverse control",
  "连入本机": "Incoming link",
  "未命名": "Untitled",
  "在这里接入、连接和配置别的电脑上的 Pilot。连上之后可以在会话里直接让它干活：派任务用 remote_pilot，执行命令或 SSH 用 remote_ssh（每个任务首次调用前会弹框请你授权，批准后同一次任务内不再重复询问）。":
    "Add, connect to and configure Pilot on other computers here. Once connected you can put it to work from a session: remote_pilot dispatches tasks, remote_ssh runs commands or SSH (the first call in a task asks for your approval; once approved, the rest of that task does not ask again).",
  "台已接入": "paired",
  "台在线": "online",
  "台允许反控": "allow reverse control",
  "还没有接入远程 Pilot": "No remote Pilot paired yet",
  "在被控那台电脑的「设备互联」里生成接入码，再回到这里点「接入远程电脑」；没有界面的命令行节点可以在同一个弹框里登记。":
    "Generate an access code in Device link on the controlled computer, then click Add a remote computer here; a headless command-line node can be enrolled in the same dialog.",
  "已允许反控": "Reverse control on",
  "反控关闭": "Reverse control off",
  "运行 {v1} 个会话": "{v1} sessions running",
  "反控已开启：这台机器可以反向连回本机执行 ssh，每次调用都要在本机弹框授权。":
    "Reverse control on: that machine can connect back here to run ssh, and every call asks for approval on this machine.",
  "反控关闭：本机可以控制它；打开后它也能反向在本机执行 ssh 命令。":
    "Reverse control off: this machine can control it; turn it on to also let it run ssh commands back here.",
  "中继": "Relay",
  "设备标识": "Device ID",
  "接入时间": "Paired at",
  "本次连接": "This connection",
  "处理中…": "Working…",
  "断开连接": "Disconnect",
  "先连上这台机器再切换反控开关": "Connect to this machine before toggling reverse control",
  "关闭反控": "Turn reverse control off",
  "开启反控": "Turn reverse control on",
  "打开 SSH 终端": "Open SSH terminal",
  "在本机内嵌终端里 ssh 到这台机器": "Open the built-in terminal and ssh into this machine",
  "先连上这台机器再打开 SSH 终端": "Connect to this machine before opening an SSH terminal",
  "先连上这台机器再打开远程桌面": "Connect to this machine before opening remote desktop",
  "经已建立的连接看对端屏幕并操作它":
    "View and control the peer's screen over the established connection",
  "已在本机内嵌终端里直连 SSH：{v1}": "Connected SSH directly in the built-in terminal: {v1}",
  "直连 SSH 不通，已改经中继打开内嵌终端（逐行执行）：{v1}":
    "Direct SSH unreachable; opened the built-in terminal via relay (line-by-line): {v1}",
  "远程终端": "Remote terminal",
  "经中继": "Via relay",
  "关闭终端": "Close terminal",
  "与对方在同一局域网，已走直连 SSH（完整交互）":
    "Same LAN as the peer: direct SSH with full interactivity",
  "直连不通，已改经中继逐行执行；对方开启 SSH 后可直连":
    "Direct connection failed; running line-by-line via relay. Enable SSH on the peer to connect directly.",
  "对方没有开启 SSH，当前经中继逐行执行。":
    "SSH is not enabled on the peer; running line-by-line via relay.",
  "会话已结束": "Session ended",
  "连接已断开": "Connection closed",
  "会话已结束：{v1}": "Session ended: {v1}",
  "{v1}（exit {v2}）": "{v1} (exit {v2})",
  "已退出": "Exited",
  "已关闭": "Closed",
  "SSH 连接失败或已断开（请检查对方 SSH 服务与网络后重连）":
    "SSH connection failed or was lost (check the peer's SSH service and network, then reconnect)",
  "打开 SSH 终端失败（{v1}）：{v2}": "Failed to open the SSH terminal ({v1}): {v2}",
  "远程 Pilot：接入、连接、反控开关与远程会话入口": "Remote Pilot: pairing, connections, reverse control and remote session entry",
  "打开 SSH 终端失败：{v1}": "Failed to open the SSH terminal: {v1}",
  "「共享」设置页": "Sharing settings pane",
  "「可选功能」设置页": "Optional Features settings pane",
  "已在对方电脑上打开{v1}，请对方开启 SSH 服务后再点「打开 SSH 终端」":
    "Opened {v1} on the other computer. Ask them to turn on SSH, then click Open SSH terminal.",
  "{v1}；请在对方电脑上执行：{v2}":
    "{v1}; run this on the other computer: {v2}",
  "对方无法自动打开设置页":
    "Could not open the settings page on the other computer automatically",
  "打开对方设置页失败：{v1}":
    "Failed to open the settings page on the other computer: {v1}",
  "在对方电脑上打开系统设置页；仍需对方本人开启 SSH 服务":
    "Open the system settings page on the other computer; the person there still has to turn on SSH",
  "已改名为「{v1}」": "Renamed to \"{v1}\"",
  "已恢复对方自报的名称": "Restored the name reported by the remote computer",
  "改名失败：{v1}": "Rename failed: {v1}",
  "远程连接名称": "Remote connection name",
  "留空则显示对方自报的名字": "Leave empty to show the name the remote computer reports",
  "保存名称": "Save name",
  "修改远程连接名称": "Rename this remote connection",
  "修改远程连接显示的名称": "Change the name shown for this remote connection",
  "已允许反控本机的 Pilot": "Pilots allowed to control this computer",
  "别的 Pilot 连到本机并打开了反控后会出现在这里：本机可以通过 remote_pilot / remote_ssh 反向调用它们。":
    "A Pilot that connects here and turns on reverse control shows up in this list: this computer can call it back with remote_pilot / remote_ssh.",
  "反控对端": "Reverse peer",
  // 手机连接弹窗「本机权限与授权」区块
  "本机权限与授权": "Local permissions & authorization",
  "下面是这台电脑上 Pilot 依赖、需要你在系统设置里亲自开启的权限。不开启只影响对应能力，其余功能照常可用。":
    "Permissions this computer's Pilot relies on that you need to enable in system settings yourself. Leaving one off only limits the matching capability; everything else still works.",
  "SSH 服务（远程登录）": "SSH service (Remote Login)",
  "不开启时，另一台 Pilot 的「打开 SSH 终端」和 remote_ssh 的 SSH 直连隧道用不了（remote_ssh 仍可回落中继执行命令）。":
    "When off, another Pilot cannot use Open SSH terminal or the direct SSH tunnel behind remote_ssh (remote_ssh can still fall back to the relay).",
  "打开 SSH 设置": "Open SSH settings",
  "屏幕录制": "Screen Recording",
  "不授权时，截图、列出窗口和抓帧得到的画面会缺失或全黑。":
    "Without it, screenshots, window capture and frames taken while driving come out missing or black.",
  "打开屏幕录制设置": "Open Screen Recording settings",
  "自动化（控制「终端」）": "Automation (control Terminal)",
  "不授权时，在这台电脑上点「打开 SSH 终端」无法让「终端」应用新开标签执行 ssh。":
    "Without it, Open SSH terminal on this computer cannot open a new tab in Terminal to run ssh.",
  "打开自动化设置": "Open Automation settings",
  "系统通知": "System notifications",
  "不开启时，任务完成、定时任务到点和审批请求的系统通知不会弹出。":
    "When off, system notifications for finished tasks, due scheduled tasks and approval requests will not appear.",
  "未开启": "Off",
  "需确认": "Check manually",
  "本地网络与防火墙": "Local network & firewall",
  "不放行时，手机或另一台 Pilot 不能在同一局域网直接连上这台电脑，只能走中继。":
    "Without it, a phone or another Pilot cannot connect directly on the same LAN and has to use the relay.",
  "打开网络放行设置": "Open network settings",
  "已打开对应的系统设置页，请在该页里开启或勾选后回到这里。":
    "Opened the matching settings page. Turn it on there, then come back here.",
  "没能打开系统设置页，请手动打开系统设置":
    "Could not open the settings page. Open system settings manually.",
  "完全磁盘访问（文稿、桌面、下载）": "Full Disk Access (Documents, Desktop, Downloads)",
  "不授权时，Pilot 在「文稿」「桌面」「下载」里读写工作区文件、执行命令、导出和保存检查点会被系统拦下或反复弹窗（默认工作区就在「文稿 / Pilot」）。":
    "Without it, Pilot is blocked or repeatedly prompted when reading and writing workspace files, running commands, exporting or saving checkpoints in Documents, Desktop or Downloads (the default workspace lives in Documents/Pilot).",
  "打开完全磁盘访问设置": "Open Full Disk Access settings",
  "开机自启（登录项）": "Open at login (login item)",
  "不开启时，电脑重启后 Pilot 不会自动启动，定时任务、设备互联和远程控制要等手动打开 Pilot 后才恢复。":
    "When off, Pilot does not start by itself after a reboot; scheduled tasks, device link and remote control resume only after Pilot is opened by hand.",
  "打开启动项设置": "Open startup settings",
  "反控本机的设备": "Devices that control this computer",
  "远程桌面": "Remote desktop",
  "远程桌面：{name}": "Remote desktop: {name}",
  "远程屏幕": "Remote screen",
  "两端都安装并启用「远程桌面」插件后才能开始。":
    "Both sides need the Remote desktop plugin installed and enabled before this can start.",
  "对端还没有安装「远程桌面」插件：请先在那台电脑上安装并启用它。":
    "The peer has not installed the Remote desktop plugin: install and enable it on that computer first.",
  "对端装了「远程桌面」插件但还没启用：请在那台电脑的插件页里启用。":
    "The peer has the Remote desktop plugin installed but not enabled: enable it on that computer's plugins page.",
  "对端还没有授予远程桌面权限：请在那边允许抓屏与输入。":
    "The peer has not granted remote desktop permissions: allow screen capture and input there.",
  "对端的「远程桌面」插件清单无效：请把插件更新到最新版本。":
    "The peer's Remote desktop plugin manifest is invalid: update the plugin to the latest version.",
  "对端的插件宿主还没准备好：请先在那台电脑的设置里启用插件功能。":
    "The peer's plugin host is not ready: enable plugins in that computer's settings first.",
  "正在检查对端的远程桌面插件…": "Checking the peer's Remote desktop plugin…",
  "取不到对端的远程桌面状态：{reason}": "Could not read the peer's remote desktop status: {reason}",
  "重新检查": "Check again",
  "正在取第一帧画面…": "Fetching the first frame…",
  "拉取画面失败：{reason}": "Failed to fetch a frame: {reason}",
  "要发送的文字（回车发送）": "Text to send (Enter to send)",
  "发送文字": "Send text",
  "这个操作会把工作区「{v1}」从 Pilot 移除，并且删除磁盘上的该目录，无法撤销；该工作区的会话、运行记录与专员范围会一并移除。":
    "This removes the workspace “{v1}” from Pilot and deletes that folder on disk. It cannot be undone; the workspace's sessions, run history and specialist scope are removed too.",
  "这个操作只会把工作区「{v1}」从 Pilot 移除（会话与运行记录一并移除），不会删除磁盘上的目录。":
    "This only removes the workspace “{v1}” from Pilot (its sessions and run history are removed too). The folder on disk is kept.",
  "已到单次上限 {v1} 轮，更早的轮次请到原始会话里查看。":
    "Reached the limit of {v1} rounds per load; view earlier rounds in the original session.",
  "还有更早的 {v1} 轮未加载": "{v1} earlier rounds are not loaded yet",
  "再加载 {v1} 轮": "Load {v1} more rounds",
  "命中 {v1} 条 · 来自 {v2} 个会话{v3}": "{v1} hits · from {v2} sessions{v3}",
  " · 仅显示前 {v1} 条，可缩小范围或打开会话查看":
    " · showing only the first {v1} hits; narrow the search or open a session to see more",
  "链接较多，只列出最近 {v1} 条，更早的请到对话记录里查看。":
    "Many links: only the latest {v1} are listed; see the chat transcript for earlier ones.",
  "正在搜索轮次…": "Searching rounds…",
  "在全量 {v1} 轮中命中 {v2} 轮": "{v2} of {v1} rounds matched",
  "（显示最近 {v1} 轮）": " (showing the latest {v1} rounds)",
  "已显示最近 {v1} 轮，还有更早的 {v2} 轮未加载":
    "Showing the latest {v1} rounds; {v2} earlier rounds are not loaded yet",
  "已到单次上限 {v1} 轮，更早的轮次请在对话记录里查看。":
    "Reached the limit of {v1} rounds per load; view earlier rounds in the chat transcript.",
  "正在加载更早的轮次…": "Loading earlier rounds…",
  "只列出最近 {v1} 条，更多请在会话检索里查看":
    "Only the latest {v1} are listed; see session search for more",
  "移除工作区 {v1}{v2}": "Remove workspace {v1}{v2}",
  "（并删除磁盘目录）": " (and delete the folder on disk)",
  "（只移除登记，不删磁盘文件）": " (unregister only, keep files on disk)",
  "搜索待办内容": "Search todo text",
  "搜索待办": "Search todos",
  "没有匹配的待办": "No matching todos",
  "换一个关键词，或清空搜索查看全部待办。": "Try another keyword, or clear the search to see all todos.",
  "清除筛选": "Clear filters",
  "匹配 {v1} / 共 {v2} 个文件": "{v1} of {v2} files match",
  "搜索收藏的文件名或路径": "Search favorite file names or paths",
  "搜索收藏": "Search favorites",
  "还没有收藏": "No favorites yet",
  "没有匹配的收藏": "No matching favorites",
  "搜索记忆内容": "Search memory text",
  "搜索记忆": "Search memory",
  "写一条记忆": "Write a memory",
  "换一个关键词，或清除筛选查看全部记忆。": "Try another keyword, or clear the filters to see all memory.",
  "按名称、说明或使用场景搜索技能": "Search skills by name, description or usage",
  "换个关键词，或清空搜索查看全部技能。": "Try another keyword, or clear the search to see all skills.",
  "搜索技能": "Search skills",
  "按名称或说明搜索工具": "Search tools by name or description",
  "搜索工具": "Search tools",
  "查看全部工具": "View all tools",
  "按名称或职责搜索专员": "Search specialists by name or responsibility",
  "搜索专员": "Search specialists",
  "还没有专员": "No specialists yet",
  "没有匹配的专员": "No matching specialists",
  "换个关键词，或清空搜索查看全部专员。": "Try another keyword, or clear the search to see all specialists.",
  "查看全部定时任务": "View all scheduled tasks"
}

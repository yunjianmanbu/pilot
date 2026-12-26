import type { AppLocale } from '../shared/i18n'
import type { UpdateState } from '../shared/types'

/**
 * 主进程里少量直接展示在界面上的状态文案。
 *
 * 智能体提示词、工具描述和日志不在这里翻译；这里只覆盖设置页会显示的
 * 解释文本，避免英文界面里混入中文。未收录的文案原样返回。
 */
const en: Record<string, string> = {
  '沙箱未启用。': 'Sandbox disabled.',
  '未检测到可用的 WSL2 + bubblewrap。Windows 原生环境没有 Claude Code 式的 OS 沙箱；命令会以普通权限运行并逐次请求确认。':
    'No usable WSL2 + bubblewrap found. Windows has no OS sandbox like Claude Code, so commands run with normal permissions and ask for confirmation each time.',
  '已检测到 WSL2 + bubblewrap：命令在 WSL 中运行，工作区可写、其余文件系统只读，可按设置关闭网络。Windows 项目依赖在该环境中可能不兼容，请先验证。':
    'WSL2 + bubblewrap detected: commands run in WSL with a writable workspace and a read-only filesystem elsewhere; network can be disabled in settings. Windows project dependencies may not work there — verify first.',
  '未检测到可用的 bubblewrap；命令会以普通权限运行并逐次请求确认。':
    'No usable bubblewrap found; commands run with normal permissions and ask for confirmation each time.',
  '已检测到 bubblewrap：工作区可写、其余文件系统只读，可按设置关闭网络。':
    'bubblewrap detected: the workspace is writable, the rest of the filesystem is read-only, and network can be disabled in settings.',
  '已检测到 macOS Seatbelt：工作区可写、其余文件系统只读，可按设置关闭网络。':
    'macOS Seatbelt detected: the workspace is writable, the rest of the filesystem is read-only, and network can be disabled in settings.',
  '未找到 Git Bash。请安装 Git for Windows，或改为「自动 / cmd」。':
    'Git Bash not found. Install Git for Windows, or switch to “Auto / cmd”.',
  '使用 wsl.exe -e bash -lc 执行；工作区路径由 WSL 自动映射。':
    'Runs through wsl.exe -e bash -lc; WSL maps workspace paths automatically.',
  '未检测到可用的 WSL 发行版（或 wsl.exe 不存在）。请安装 WSL，或改为「自动 / cmd」。':
    'No usable WSL distribution found (or wsl.exe is missing). Install WSL, or switch to “Auto / cmd”.',
  '未找到 Git Bash，自动改用 WSL 中的 bash；需要已安装可用的 Linux 发行版。':
    'Git Bash not found; using bash inside WSL instead. A usable Linux distribution is required.',
  '未找到 Git Bash 或 WSL，自动使用 cmd.exe。命令仍按 cmd 语法执行。':
    'Git Bash and WSL were not found; using cmd.exe. Commands still follow cmd syntax.',
  '当前平台暂不支持应用内更新。': 'In-app updates are not supported on this platform.',
  '在线更新已被禁用。': 'In-app updates are disabled.',
  '尚未检查更新。': 'Not checked yet.',
  '正在检查更新…': 'Checking for updates…',
  '已是最新版本。': 'You are up to date.',
  '正在安装更新，Pilot 将退出并在完成后重新启动…':
    'Installing the update. Pilot will quit and restart when it finishes.',
  '正在安装到当前用户目录并更新，Pilot 将退出并在完成后重新启动…':
    'Installing to your user folder and updating. Pilot will quit and restart when it finishes.',
  '当前环境不支持自动安装更新。': 'This environment does not support automatic updates.',
  '没有已下载的更新。': 'There is no downloaded update.',
  '安装包大小与清单不一致，请重新下载。':
    'The installer size does not match the manifest. Download it again.',
  '安装包校验失败，请重新下载。': 'Installer verification failed. Download it again.',
  '安装已取消：需要在 Windows 授权框里点「是」才能继续。':
    'Install cancelled: click “Yes” in the Windows permission prompt to continue.',
  '安装包 SHA-256 校验失败，请重试。': 'Installer SHA-256 verification failed. Try again.',
  '复盘至少需要一个可读取的目录': 'A review needs at least one readable folder.',
  '会话不存在': 'Session not found.',
  '请输入要问的问题': 'Type a question for the observer first.',
  '还没有可用的模型 API Key，请先在「模型」页配置':
    'No model API key is configured yet. Add one on the Models page first.',
  '观察者没有返回内容，请再问一次': 'The observer returned nothing. Ask again.',
  '复盘需要一个主工作区': 'A review needs a primary workspace.',
  '请先打开主工作区，再创建复盘会话': 'Open the primary workspace before starting a review.',
  '手机连接尚未初始化': 'Phone connection is not initialized yet.',
  '图片太大，请压缩后再添加': 'This image is too large. Compress it and try again.',
  '请先等待当前任务结束（或暂停）再创建副本':
    'Wait for the current task to finish (or pause it) before duplicating.',
  '请先等待当前任务结束或暂停后再撤销':
    'Wait for the current task to finish or pause it before undoing.',
  '请先等待当前任务结束或暂停后再创建回退点':
    'Wait for the current task to finish or pause it before creating a checkpoint.',
  '请先等待当前任务结束或暂停后再回退':    'Wait for the current task to finish or pause it before rolling back.',
  '请选择反馈类型': 'Choose what kind of feedback this is.',
  '请填写一句话概括': 'Add a one-line summary.',
  '请填写具体内容': 'Describe the details.',
  '无法打开反馈文件夹': 'Could not open the feedback folder.',
  '待办不存在': 'That todo no longer exists.',
  '该待办已发送': 'That todo has already been sent.',
  '待办内容不能为空': 'Todo content cannot be empty.',
  '已发送的待办不能编辑': 'A sent todo cannot be edited.',
  '已发送的待办不能再转为定时任务': 'A sent todo cannot become a scheduled task.',
  '定时任务不存在': 'That scheduled task no longer exists.',
  '定时任务内容不能为空': 'Scheduled task content cannot be empty.',
  '请选择每天执行的时间': 'Pick a time for the daily run.',
  '中继地址必须是 wss:// 或 ws:// 地址，且不能包含用户名或密码。':
    'The relay address must be a wss:// or ws:// URL without a username or password.',
  '选择的路径不是文件夹': 'The selected path is not a folder.',
  '新建的目录不在授权范围内': 'The new folder is outside the authorized range.',
  '快照': 'Snapshot',
  '二进制文件无法预览差异。': 'This is a binary file, so its diff cannot be shown.',
  '这个会话没有可用的基线回退点，无法安全撤销。':
    'This session has no usable baseline checkpoint, so it cannot be reverted safely.',
  '基线快照读取失败，无法比较或撤销。':
    'The baseline snapshot could not be read, so it cannot be compared or reverted.',
  '基线中的这个文件是二进制内容，无法预览差异，但仍可撤销。':
    'This file is binary in the baseline, so its diff cannot be shown, but it can still be reverted.',
  '基线回退点不完整，无法确认这个文件是否为新建，已禁用撤销。':
    'The baseline checkpoint is incomplete, so it is unclear whether this file is new; revert is disabled.',
  '回退点服务未初始化': 'The checkpoint service is not initialized.',
  '这个文件不是本次会话修改的产物': 'This file was not changed by this session.',
  '这个会话没有可用的基线回退点': 'This session has no usable baseline checkpoint.',
  '系统找不到这个文件': 'The system cannot find this file',
  '这台机器没有打开 .html 的程序': 'No program on this machine opens .html files',
  '这个文件在打开前已经被移走或删除，刷新文件列表后再试':
    'This file was moved or deleted before it could be opened. Refresh the file list and try again.',
  '可点「在文件夹中显示」后手动打开': 'Reveal it in the folder and open it by hand',
  '更新下载地址无效。': 'The update download URL is invalid.',
  '更新下载地址不能包含凭据。': 'The update download URL cannot contain credentials.',
  '更新下载地址必须使用 HTTPS。': 'The update download URL must use HTTPS.',
  '更新清单格式不正确。': 'The update manifest has the wrong format.',
  '更新清单不属于 Pilot。': 'This update manifest does not belong to Pilot.',
  '更新清单的版本号无效。': 'The update manifest has an invalid version.',
  '当前仅支持 stable 更新通道。': 'Only the stable update channel is supported.',
  '这是开发版，不参与在线更新；要换版本请重新构建并安装。':
    'This is a dev build. It does not update online — rebuild and install to change it.',
  '更新清单缺少安装包大小。': 'The update manifest is missing the installer size.',
  '更新清单的安装包大小超出允许范围。':
    'The installer size in the update manifest is out of range.',
  '更新清单的 SHA-256 校验值无效。':
    'The update manifest has an invalid SHA-256 checksum.',
  '先填写接口地址，再从下拉里选模型。':
    'Enter the endpoint URL first, then pick a model from the list.',
  '没有可用密钥，先显示上次拉到的列表。':
    'No usable key yet, so this is the list fetched last time.',
  '填入 API Key 后可以一键获取该厂商的最新模型名。':
    "Add an API key to fetch this provider's current model names in one click.",
  '本机更新目录里的安装包路径无效，请重新出包。':
    'The installer path in the local update folder is invalid; build the dev package again.',
  '本机安装包 SHA-256 与清单不一致。': "The local installer's SHA-256 does not match the manifest.",
}

const bashInUse = /^使用 Git Bash：(.+)$/
const updateAvailable = /^发现新版本 v(.+)（(.+)）。$/
const updateCheckFailed = /^检查更新失败：(.+)$/
const updateDownloading = /^正在下载 v(.+)… (\d+)%$/
const updateDownloadingStart = /^正在下载 v(.+)…$/
const updateIncrementalDownloading = /^正在增量下载 v(.+)… (\d+)%$/
const updateIncrementalDownloadingStart = /^正在增量下载 v(.+)…$/
const updateIncrementalReady = /^v(.+) 已下载并通过校验（增量 (.+)），重启后安装。$/
const updateIncrementalReadyDev = /^v(.+) 已下载并通过校验（增量 (.+)）；开发模式下不会执行安装。$/
const updateReady = /^v(.+) 已下载并通过校验，重启后安装。$/
const updateReadyDev = /^v(.+) 已下载并通过校验；开发模式下不会执行安装。$/
const updateDownloadFailed = /^下载更新失败：(.+)$/
const installerSizeMismatch = /^安装包大小不一致（期望 (.+) 字节，实际 (.+) 字节）。$/
const reviewSessionMissing = /^复盘范围内的会话不存在：(.+)$/
const manualSnapshot = /^手动快照 (.+)$/
const maxPhoneRoots = /^最多授权 (\d+) 个目录$/
const workspaceLimit = /^工作区数量已达上限（(\d+)）$/
// 模型目录的说明由主进程拼出（带 host、状态码与错误原因），所以按形状翻译。
const catalogUnreachableCached = /^连不上 (.+)（(.+)），显示上次拉到的列表。$/
const catalogUnreachableFresh = /^连不上 (.+)（(.+)），先用手填或内置清单。$/
const catalogKeyRejected = /^(.+) 拒绝了这把密钥（(\d+)），先确认 Key 与地址属于同一厂商。$/
const catalogNoEndpointStatus = /^(.+) 这个地址不提供模型列表接口，请手动填写模型名。$/
const catalogRateLimited = /^(.+) 触发了限流（(\d+)），稍后点刷新重试。$/
const catalogBadStatus = /^(.+) 返回 (\d+)，暂时拿不到模型列表。$/
const catalogEmptyList = /^(.+) 返回了空的模型列表，先手动填写模型名。$/
const catalogNoEndpointCached = /^(.+) 没有模型列表接口，显示上次拉到的列表；也可以直接手填模型名。$/
const catalogNoEndpointFresh = /^(.+) 没有模型列表接口，请手动填写模型名。$/

// 开发版的更新只看本机目录（`update/local-source.ts`），不经过服务器。这些消息带版本、
// 字节数和目录路径，桌面英文界面与手机拿到的是同一条 `message`，所以按形状翻译。
const devLocalPendingMiss = /^(.+)（本机更新目录暂无可读构建：(.+)）$/
const devLocalPendingFail = /^(.+)（本次检查本机构建失败：(.+)）$/
const devLocalChecking = /^正在检查本机更新目录…$/
const devLocalOffline = /^开发版不联网：(.+)。先跑 package-dev\.mjs 出包（脚本会把安装包自动投放进来），再检查更新。$/
const devLocalUnusable = /^本机更新目录不可用：(.+)$/
const devLocalNewerThanFetched = /^本机目录里有新构建 v(.+?)（(.+)），比已取到的 v(.+) 更新。$/
const devLocalNewer = /^本机目录里有新构建 v(.+?)（(.+)，无需联网）。$/
const devLocalUpToDate = /^已是最新构建：本机目录里没有比 v(.+) 更新的安装包。$/
const devLocalCopying = /^正在从本机更新目录取 v(.+)…$/
const devLocalReady = /^v(.+) 已从本机更新目录取到并通过 SHA-256 校验，重启后安装。$/
const devLocalCopyFailed = /^读取本机安装包失败：(.+)$/
const devLocalDirMissing = /^本机更新目录还不存在（(.+)）$/
const devLocalNoInstaller = /^本机更新目录里还没有开发版安装包（(.+)）$/
const devLocalBadJson = /^latest\.json 不是有效的 JSON$/
const devLocalNotObject = /^latest\.json 内容不是一个对象$/
const devLocalBadVersion = /^latest\.json 的 version 不是合法版本号$/
const devLocalFileName = /^latest\.json 的 file 必须是本机更新目录里的文件名$/
const devLocalInstallerMissing = /^latest\.json 指向的安装包不存在：(.+)$/
const devLocalSizeMismatch = /^(.+) 的实际大小 (\d+) 与清单声明的 (\d+) 不一致$/

const untrustedUpdateHost = /^不允许从 (.+) 下载更新。$/
const manifestMissing = /^更新清单缺少(.+)。$/
const manifestBadFormat = /^更新清单的(.+)格式不正确。$/
const manifestTooLong = /^更新清单的(.+)过长。$/

const manifestLabels: Record<string, string> = {
  应用名称: 'app name',
  版本号: 'version',
  更新通道: 'update channel',
  下载地址: 'download URL',
  校验值: 'checksum',
  平台: 'platform',
  发布日期: 'release date',
  更新说明: 'release notes',
}

function manifestLabel(value: string): string {
  return manifestLabels[value] ?? value
}
const bashAuto = /^自动选择 Git Bash：(.+)$/
const posixShell = /^非 Windows 系统使用 \$SHELL（(.+)），此选项不影响执行。$/
const cmdInUse = /^使用 (.+) 执行。支持管道、重定向和 %VAR% 变量，兼容 \.bat\/\.cmd。$/
const feedbackTooLong = /^(概括|内容|联系方式)请控制在 (\d+) 个字符以内$/
const feedbackFieldLabels: Record<string, string> = {
  概括: 'The summary',
  内容: 'The description',
  联系方式: 'The contact',
}

export function localizeMain(source: string, locale: AppLocale): string {
  if (locale !== 'en') return source
  const exact = en[source]
  if (exact) return exact
  let match = source.match(bashInUse)
  if (match) return `Using Git Bash: ${match[1]}`
  match = source.match(bashAuto)
  if (match) return `Using Git Bash automatically: ${match[1]}`
  match = source.match(posixShell)
  if (match) return `Non-Windows systems use $SHELL (${match[1]}); this option does not affect execution.`
  match = source.match(cmdInUse)
  if (match)
    return `Runs with ${match[1]}. Pipes, redirects and %VAR% work, and .bat/.cmd files are supported.`
  match = source.match(feedbackTooLong)
  if (match) return `${feedbackFieldLabels[match[1] ?? ''] ?? 'The text'} must be ${match[2]} characters or fewer.`
  match = source.match(updateAvailable)
  if (match) return `v${match[1]} is available (${match[2]}).`
  match = source.match(updateCheckFailed)
  if (match) return `Update check failed: ${localizeMain(match[1] ?? '', locale)}`
  match = source.match(updateDownloading)
  if (match) return `Downloading v${match[1]}… ${match[2]}%`
  match = source.match(updateDownloadingStart)
  if (match) return `Downloading v${match[1]}…`
  match = source.match(updateIncrementalDownloadingStart)
  if (match) return `Downloading v${match[1]} incrementally…`
  match = source.match(updateIncrementalDownloading)
  if (match) return `Downloading v${match[1]} incrementally… ${match[2]}%`
  match = source.match(updateIncrementalReady)
  if (match)
    return `v${match[1]} downloaded and verified (incremental, ${match[2]}); it installs after a restart.`
  match = source.match(updateIncrementalReadyDev)
  if (match)
    return `v${match[1]} downloaded and verified (incremental, ${match[2]}); installation is skipped in development mode.`
  match = source.match(updateReady)
  if (match) return `v${match[1]} downloaded and verified; it installs after a restart.`
  match = source.match(updateReadyDev)
  if (match) return `v${match[1]} downloaded and verified; installation is skipped in development mode.`
  match = source.match(updateDownloadFailed)
  if (match) return `Update download failed: ${localizeMain(match[1] ?? '', locale)}`
  match = source.match(installerSizeMismatch)
  if (match)
    return `Installer size mismatch (expected ${match[1]} bytes, received ${match[2]} bytes).`
  match = source.match(reviewSessionMissing)
  if (match) return `Session not found in the review scope: ${match[1]}`
  match = source.match(manualSnapshot)
  if (match) return `Manual snapshot ${match[1]}`
  match = source.match(maxPhoneRoots)
  if (match) return `At most ${match[1]} folders can be authorized`
  match = source.match(workspaceLimit)
  if (match) return `Workspace limit reached (${match[1]})`
  match = source.match(catalogUnreachableCached)
  if (match) return `Cannot reach ${match[1]} (${match[2]}); showing the list fetched last time.`
  match = source.match(catalogUnreachableFresh)
  if (match) return `Cannot reach ${match[1]} (${match[2]}); type a model name or use the built-in list.`
  match = source.match(catalogKeyRejected)
  if (match)
    return `${match[1]} rejected this key (${match[2]}); check that the key and the URL belong to the same provider.`
  match = source.match(catalogNoEndpointStatus)
  if (match) return `${match[1]} does not expose a model list at this URL; type the model name.`
  match = source.match(catalogRateLimited)
  if (match) return `${match[1]} is rate limiting (${match[2]}); refresh again later.`
  match = source.match(catalogBadStatus)
  if (match) return `${match[1]} returned ${match[2]}, so the model list is not available right now.`
  match = source.match(catalogEmptyList)
  if (match) return `${match[1]} returned an empty model list; type the model name.`
  match = source.match(catalogNoEndpointCached)
  if (match)
    return `${match[1]} has no model list endpoint; showing the list fetched last time, and typing a name still works.`
  match = source.match(catalogNoEndpointFresh)
  if (match) return `${match[1]} has no model list endpoint; type the model name.`
  // 拼接型：前缀是上一条状态，括号里是本次原因，两段都要继续翻。
  match = source.match(devLocalPendingMiss)
  if (match)
    return `${localizeMain(match[1] ?? '', locale)} (no readable build in the local update folder right now: ${localizeMain(match[2] ?? '', locale)})`
  match = source.match(devLocalPendingFail)
  if (match)
    return `${localizeMain(match[1] ?? '', locale)} (checking the local build failed this time: ${localizeMain(match[2] ?? '', locale)})`
  match = source.match(devLocalChecking)
  if (match) return 'Checking the local update folder…'
  match = source.match(devLocalOffline)
  if (match)
    return `The dev build stays offline: ${localizeMain(match[1] ?? '', locale)}. Run package-dev.mjs first (the script drops the installer in automatically), then check again.`
  match = source.match(devLocalUnusable)
  if (match)
    return `The local update folder is unusable: ${localizeMain(match[1] ?? '', locale)}`
  match = source.match(devLocalNewerThanFetched)
  if (match)
    return `A newer local build v${match[1]} is ready (${match[2]}); it is newer than the v${match[3]} already fetched.`
  match = source.match(devLocalNewer)
  if (match) return `A newer local build v${match[1]} is ready (${match[2]}, no network needed).`
  match = source.match(devLocalUpToDate)
  if (match)
    return `Already the newest build: the local update folder has nothing newer than v${match[1]}.`
  match = source.match(devLocalCopying)
  if (match) return `Copying v${match[1]} from the local update folder…`
  match = source.match(devLocalReady)
  if (match)
    return `v${match[1]} was copied from the local update folder and passed the SHA-256 check; it installs after a restart.`
  match = source.match(devLocalCopyFailed)
  if (match)
    return `Reading the local installer failed: ${localizeMain(match[1] ?? '', locale)}`
  match = source.match(devLocalDirMissing)
  if (match) return `The local update folder does not exist yet (${match[1]})`
  match = source.match(devLocalNoInstaller)
  if (match) return `The local update folder has no dev installer yet (${match[1]})`
  match = source.match(devLocalBadJson)
  if (match) return 'latest.json is not valid JSON'
  match = source.match(devLocalNotObject)
  if (match) return 'latest.json does not contain a JSON object'
  match = source.match(devLocalBadVersion)
  if (match) return 'the version in latest.json is not a valid version number'
  match = source.match(devLocalFileName)
  if (match) return 'the file field in latest.json must be a file name inside the local update folder'
  match = source.match(devLocalInstallerMissing)
  if (match) return `latest.json points at an installer that does not exist: ${match[1]}`
  match = source.match(devLocalSizeMismatch)
  if (match)
    return `${match[1]} is ${match[2]} bytes but the manifest declares ${match[3]}`
  match = source.match(untrustedUpdateHost)
  if (match) return `Updates cannot be downloaded from ${match[1]}.`
  match = source.match(manifestMissing)
  if (match) return `The update manifest is missing ${manifestLabel(match[1] ?? '')}.`
  match = source.match(manifestBadFormat)
  if (match) return `The update manifest's ${manifestLabel(match[1] ?? '')} has the wrong format.`
  match = source.match(manifestTooLong)
  if (match) return `The update manifest's ${manifestLabel(match[1] ?? '')} is too long.`
  return source
}

/**
 * Session titles are stored data, but the defaults and generated prefixes are
 * UI chrome. Translate only those known shapes; user-written titles pass through.
 */
export function localizeSessionTitle(title: string, locale: AppLocale): string {
  if (locale !== 'en' || !title) return title
  const copy = title.match(/^(.*?)(?:\s*·\s*)副本$/)
  const base = copy?.[1] ?? title
  let result = base
  if (base === '新任务') result = 'New task'
  else if (base === '复盘评估') result = 'Review'
  else if (base.startsWith('复盘：')) result = `Review: ${base.slice('复盘：'.length)}`
  else if (base.startsWith('复盘 · ')) result = `Review · ${base.slice('复盘 · '.length)}`
  else if (base.startsWith('修复：')) result = `Fix: ${base.slice('修复：'.length)}`
  return copy ? `${result} · Copy` : result
}

/** Localize the messages the update dialog renders; statuses stay as-is. */
export function localizeUpdateState(state: UpdateState, locale: AppLocale): UpdateState {
  return { ...state, message: localizeMain(state.message, locale) }
}

/** Localize the optional notes attached to file changes in the Changes view. */
export function localizeChanges<T extends { note?: string }>(changes: T[], locale: AppLocale): T[] {
  return changes.map((change) =>
    change.note ? { ...change, note: localizeMain(change.note, locale) } : change,
  )
}

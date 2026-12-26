// One-shot commands, shell lines and git helpers.
// Split out of src/main/workspace.ts; statements are moved verbatim.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import type { ShellInterpreter } from '../../shared/types'
import {
  mediaFileUrlFor,
  mediaDirUrlFor,
  mediaUrlFor,
  dirOf,
  isTextKind,
  previewKindOf,
  type PreviewKind,
} from '../../shared/media'
import { ephemeralDirSegment, looksEphemeralDirPath } from '../../shared/checkpoint-ignore'
import { buildSandboxPlan } from '../sandbox'
import { redactSecrets } from '../agent/redact'
import { ensureGitBashToolPath, gitBashLoginEnvironment, resolveShellLaunch } from '../shell'
import { diskSpace, diskWarning } from '../system-info'
import { autonomyPathDenial } from '../../shared/autonomy'
import { MAX_COMMAND_OUTPUT_BYTES, workspaceRoot } from './shared'
import { killWindowsTree } from './process-tree'
import { resolveShimLaunch } from './windows-shim'
import { createStallWatch, stallFailureMessage, type StallInfo, type StallWatch } from './stall-watch'

/** 超过这个长度的整条命令行不走 `bash -c`：Windows Git Bash 在 ~8,187 字符处静默截断。 */
const LONG_SHELL_SCRIPT_CHARS = 7_000

export interface CommandOutput {
  ok: boolean
  output: string
  error?: string
  exitCode: number | null
  durationMs: number
  metadata: Record<string, unknown>
  /** 命令因用户暂停/停止而被终止：不是命令失败。 */
  interrupted?: boolean
  /**
   * 命令因「完全没进展」被看门狗提前中止（不是跑满超时）。
   * 单列一个字段而不是只靠 error 文案，调用方（循环、界面、测试）才能区分
   * 「太慢」和「卡住」——两者该给的下一步不一样。
   */
  stalled?: boolean
}

export function truncateOutput(text: string): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= MAX_COMMAND_OUTPUT_BYTES) return { text, truncated: false }
  const headBytes = Math.floor(MAX_COMMAND_OUTPUT_BYTES * 0.65)
  const tailBytes = Math.floor(MAX_COMMAND_OUTPUT_BYTES * 0.25)
  const head = buffer.subarray(0, headBytes).toString('utf8')
  const tail = buffer.subarray(buffer.length - tailBytes).toString('utf8')
  return {
    text: `${head}\n…（output truncated: ${buffer.length - headBytes - tailBytes} bytes omitted; tail kept）…\n${tail}`,
    truncated: true,
  }
}

export const DENY_COMMANDS = new Set([
  'mkfs',
  'mkfs.ext4',
  'fdisk',
  'diskpart',
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
])

export function exitCodeHint(exitCode: number | null): string | null {
  switch (exitCode) {
    case 126:
      return 'found but not executable'
    case 127:
      return 'command not found; check that it is installed and on PATH'
    case 130:
      return 'interrupted'
    case 137:
      return 'killed, often by a timeout or memory limit'
    case 143:
      return 'terminated by SIGTERM'
    case 9009:
      return 'command not found (Windows cmd); check that it is installed and on PATH'
    default:
      return null
  }
}

export function commandFailureMessage(exitCode: number | null): string {
  if (exitCode === null) return 'Command was terminated before it reported an exit code (signal or crash)'
  const hint = exitCodeHint(exitCode)
  return `Command failed with exit code ${exitCode}${hint ? ` (${hint})` : ''}`
}

export function timeoutFailureMessage(timeoutMs: number): string {
  return `Command timed out after ${timeoutMs}ms (partial output included). Raise timeoutMs (max 600000) or split the command into smaller steps.`
}

/**
 * 失败原因后面补上「跑的是什么、在哪个目录跑的」。
 *
 * 只给一句 `Command failed with exit code N (no output)` 时，模型分不清是路径
 * 写错了、工具没装、还是 cwd 落在别的目录，只能再猜一次命令（本机日志里这条
 * 文案出现 140 次，带上了它就不必重猜）。命令文本先过 `redactSecrets`：参数
 * 里可能带 token，工具输出会原样进对话。
 */
function applyCommandContext(
  message: string | undefined,
  command: string,
  cwd: string,
  argv?: string[],
): string | undefined {
  if (!message) return undefined
  // 用户主动暂停/取消不是命令本身的问题，补上下文只会让模型去修一个不存在的错。
  if (message === 'Run cancelled') return message
  const line = redactSecrets([command, ...(argv ?? [])].join(' '))
    .replace(/\s+/g, ' ')
    .trim()
  const shown = line.length > 200 ? `${line.slice(0, 200)}…` : line || command
  return `${message}\nRan: ${shown}\nDirectory: ${cwd}`
}

export interface PlannedCommand {
  /** Program name or workspace-relative executable path. */
  command: string
  argv: string[]
  cwd: string
  /** Real workspace root, used for the PILOT_WORKSPACE environment variable. */
  base: string
}

/**
 * 命令的执行范围。
 *
 * 这里曾经在非自主档下把 `cwd` 与可执行文件都锁进工作区，只在完全自主档放开。
 * 那条限制留不住任何东西：`run_shell` 早就能在命令行里 `cd` 到任意位置、跑任意系统
 * 程序（它只检查 `cwd` 参数，不解析命令字符串），于是同一台机器上「run_command 挡住
 * `C:\Program Files\nodejs\node.exe`，run_shell 一条 `bash -c` 就绕过去」——真正挡住的
 * 只是摩擦：要跑系统 node、要在另一个仓库里跑一次 `npm test`、要用 `EXCEL.EXE` 打开
 * 一个文件，全都会被判成越界。
 *
 * 现在两档一致：可执行文件与 `cwd` 允许落在工作区外。真实边界一条都没动：
 * 隐私路径（`autonomyPathDenial`）、命令拒绝表（`DENY_COMMANDS`）、
 * 审批与审计层（`agent/permissions.ts`）、沙箱可写根（`runner.ts` 的
 * `sandboxWritableRoots`）仍按原样生效。
 */
export interface CommandScope {
  /** 已不再影响执行范围，保留字段只为调用方与既有测试不必改写。 */
  fullAutonomy?: boolean
}

/**
 * 解析命令的 cwd：接受工作区外的路径，隐私路径仍然拒绝。
 *
 * 不再按档位分成两个函数——分成两个正是上面那段「挡住与不挡成对出现」的来源。
 */
export async function resolveCommandCwd(
  base: string,
  input: string,
  scope: CommandScope = {},
): Promise<string> {
  const raw = input.trim() === '' ? '.' : input
  const target = isAbsolute(raw) ? resolve(raw) : resolve(base, raw)
  const denial = autonomyPathDenial(target)
  if (denial) throw new Error(denial)
  let resolved: string
  try {
    resolved = await realpath(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Path does not exist: ${raw} (current workspace: ${base}). Check the spelling.`)
    }
    throw error
  }
  const info = await stat(resolved)
  if (!info.isDirectory()) throw new Error('cwd is not a directory')
  return resolved
}

/**
 * 把整条命令行切成 argv——只在「切法与 shell 的读法完全一致」时切。
 * 模型经常把整条命令行塞进 `run_command.command`：`ls -la src`、`node --test`，
 * 以及 `node --input-type=module -e "…"` 这种带引号的探针。spawn 不经过 shell 只会
 * ENOENT，白走一步（cov4+cov5 的 31 次工具报错里有 10 次属于这一类）。
 *
 * 规则：引号外按空白分 token；单引号里原样保留（shell 也不展开）；双引号里拒绝
 * `$`、反引号与 `\"` / `\\` 这类转义（shell 会展开或改写，不猜），其余字符原样保留；
 * 引号外的任何 shell 元字符与换行一律返回 null，仍由 `shellLineHint` 指回 `run_shell`。
 */
export function splitPlainCommandLine(
  command: string,
  args: readonly string[],
): { command: string; args: string[] } | null {
  if (args.length > 0) return null
  const line = command.trim()
  if (!/\s/.test(line)) return null
  if (existsSync(line)) return null
  const tokens: string[] = []
  let current = ''
  let started = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      else if (ch === '$' || ch === '`') return null
      else if (ch === '\\') {
        // 双引号里 shell 只对这四个字符做转义；其余情况（Windows 路径）反斜杠是字面值。
        const next = line[i + 1]
        if (next === undefined || '"\\$`\n\r'.includes(next)) return null
        current += ch
      } else current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      started = true
      continue
    }
    if (ch === '\n' || ch === '\r') return null
    if (/\s/.test(ch)) {
      if (started) tokens.push(current)
      current = ''
      started = false
      continue
    }
    if ('|&;<>()$`*?~#{}!\\'.includes(ch)) return null
    current += ch
    started = true
  }
  if (quote !== null) return null
  if (started) tokens.push(current)
  if (tokens.length < 2) return null
  // `FOO=1 node x` 是 shell 的前置赋值，首段带等号就不切。
  if (tokens[0]!.includes('=')) return null
  return { command: tokens[0]!, args: tokens.slice(1) }
}

/**
 * Validate a `run_command`-shaped request and resolve its cwd/executable.
 * Shared by one-shot commands and managed long-lived processes so both obey the
 * same deny list and path checks.
 */
export async function planCommand(
  root: string,
  args: Record<string, unknown>,
  scope: CommandScope = {},
): Promise<PlannedCommand> {
  const rawCommand = typeof args['command'] === 'string' ? args['command'].trim() : ''
  if (!rawCommand || rawCommand.includes('\0')) throw new Error('command must be a non-empty string')
  const rawArgs = Array.isArray(args['args']) ? args['args'] : []
  const split = splitPlainCommandLine(
    rawCommand,
    rawArgs.map((item) => String(item)),
  )
  const command = split ? split.command : rawCommand
  const argv = split ? split.args : rawArgs.map((item) => String(item))
  // 拒绝表按切完的程序名再判一次：`shutdown /s` 这类整行也要拦住。
  const name = basename(command).toLowerCase()
  if (DENY_COMMANDS.has(name)) throw new Error(`Command "${name}" is blocked by Pilot`)
  const base = await workspaceRoot(root)
  const cwdInput = typeof args['cwd'] === 'string' ? args['cwd'] : '.'
  const cwd = await resolveCommandCwd(base, cwdInput, scope)

  // 裸命令名交给 PATH 解析；带分隔符的就是文件系统路径，必须真实存在，且不能落在
  // 隐私路径下（凭据、私钥、浏览器会话、密码库）。位置本身不再限制：工作区外的
  // node / python / EXCEL.EXE 与工作区内的程序同等对待。
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    const candidate = isAbsolute(command) ? command : resolve(cwd, command)
    const denial = autonomyPathDenial(candidate)
    if (denial) throw new Error(denial)
    const real = await realpath(candidate).catch(() => null)
    if (!real) throw new Error(`Command executable was not found${shellLineHint(command)}`)
    // 符号链接可能把「看起来在工作区里」的名字指到隐私目录，按真实路径再查一次。
    const realDenial = autonomyPathDenial(real)
    if (realDenial) throw new Error(realDenial)
  }
  return { command, argv, cwd, base }
}

/**
 * `spawn` 失败时补一句能直接照做的方向。
 *
 * Windows 上 pnpm / npx / npm 是 `.cmd` 垫片，不经 shell 的 spawn 找不到它们，
 * 报错只有 ENOENT/EINVAL，看起来像「命令不存在」。这里只说明下一步，不替模型
 * 换执行方式——自动包一层 shell 会改变审批与注入面。
 */
/**
 * 只在 shell 里存在的 POSIX 命令（Windows 上没有它们的 .exe）。
 *
 * 真实轨迹（cov8）：run_command { command: "ls -R src test" } 被切成 argv 后 spawn `ls`
 * 仍 ENOENT，提示却只说 npm/.cmd 垫片，模型接着去找 `ls.exe`。
 */
const SHELL_ONLY_ON_WINDOWS = new Set([
  'ls', 'cat', 'rm', 'cp', 'mv', 'touch', 'echo', 'pwd', 'grep', 'find', 'head', 'tail',
  'sed', 'awk', 'wc', 'sort', 'uniq', 'cut', 'tr', 'chmod', 'ln', 'which', 'xargs', 'tee',
  'basename', 'dirname', 'env', 'sleep', 'ps', 'kill',
])

export function spawnFailureHint(code?: string, program = ''): string {
  if (code !== 'ENOENT' && code !== 'EINVAL') return ''
  if (process.platform !== 'win32') {
    return ' 提示：该命令不在 PATH 里——改用 run_shell 执行整条命令行，或给出可执行文件的绝对路径。'
  }
  const bare = program.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd|bat)$/, '')
  if (bare && SHELL_ONLY_ON_WINDOWS.has(bare)) {
    return ` 提示：Windows 上没有独立的 \`${bare}\` 可执行文件，它只在 shell（Git Bash）里有——改用 run_shell 执行整条命令行；run_command 只跑真正的程序（node、python、git…）。`
  }
  return ' 提示：Windows 上 pnpm/npx/npm 这类命令是 .cmd 垫片，这里的 spawn 不经过 shell 找不到它们——改用 run_shell 执行整条命令行，或给出 .exe/.cmd 的绝对路径。'
}

/**
 * 把 spawn 失败提示**放在错误信息最前面**，而不是缀在末尾。
 *
 * 真实会话里 `run_command` 跑 `npm` 连续两次 ENOENT 后才改用 `run_shell`：提示本来
 * 就在同一行末尾，但错误前缀带着完整命令与 cwd，模型常常只读到第一段就下判断。
 * 换行只在拼接层做，`spawnFailureHint` 本身不变，测试仍按原串断言。
 */
/**
 * 整条 shell 行被塞进 `command` 时的提示。
 *
 * 真实轨迹里 `run_command` 收到 `{ command: "ls -R src test" }`：spawn 不经过
 * shell，只会 ENOENT，而原来的提示只谈 npm/.cmd 垫片，模型读完又白走一步。
 * 可安全切的整行（空白 + 引号）现在由 `splitPlainCommandLine` 直接切成 argv 跑掉，
 * 提示只在带 shell 元字符（管道、&&、重定向、展开符）或另传了 args 时出现——
 * 这时只点名 run_shell，不猜剩下的语法。
 */
export function shellLineHint(command: string): string {
  const line = command.trim()
  if (!/\s/.test(line)) return ''
  if (existsSync(line)) return ''
  return ' 提示：command 里带了 shell 语法（管道 / && / 重定向 / 变量展开）——run_command 只 spawn 一个可执行文件（不经过 shell），整条命令行交给 run_shell；只有程序与纯参数时请分开传（command: "ls", args: ["-R","src"]）。'
}

export function formatSpawnFailure(message: string, code?: string, lineHint = '', program = ''): string {
  const hint = (lineHint || spawnFailureHint(code, program)).trim()
  return hint ? `${hint}\n${message}` : message
}

export async function runCommand(
  root: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  scope: CommandScope = {},
): Promise<CommandOutput> {
  const { command, argv, cwd, base } = await planCommand(root, args, scope)
  // Windows: `npm`/`pnpm`/`npx` are .cmd shims that spawn cannot execute
  // directly. Resolve the shim and run it through cmd.exe (arguments already
  // passed the argv checks, and the shim path refuses quotes/%/newlines).
  const shim = await resolveShimLaunch(command, argv)
  const timeoutMs = Math.min(600_000, Math.max(1_000, Number(args['timeoutMs'] ?? 120_000) || 120_000))
  const startedAt = Date.now()
  // Cheap statfs before every command: a nearly full volume explains an
  // ENOSPC that would otherwise surface only midway through a long build.
  const disk = await diskSpace(base)

  return new Promise<CommandOutput>((resolvePromise) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let aborted = false
    /** 看门狗判定「安静地挂住」并提前中止了：不是超时，是没进展。 */
    let stalled = false
    let stallInfo: StallInfo | null = null
    let watch: StallWatch | null = null
    let killTimer: NodeJS.Timeout | null = null
    const child = spawn(shim?.file ?? command, shim?.args ?? argv, {
      cwd,
      env: { ...process.env, PILOT_WORKSPACE: base },
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: shim !== null,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const finish = (exitCode: number | null, error?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      watch?.stop()
      signal.removeEventListener('abort', onAbort)
      const combined = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n')
      const warning = diskWarning(disk)
      // 被用户暂停/停止打断的命令本来就不会有输出，不补「(no output)」占位：
      // 那句话读起来像命令跑完了却没打印任何东西。
      const body = warning
        ? combined
          ? `${combined}\n\n${warning}`
          : warning
        : combined || (aborted ? '' : '(no output)')
      const { text, truncated } = truncateOutput(body)
      const failure = applyCommandContext(
        error ??
          (stalled && stallInfo
            ? stallFailureMessage(stallInfo, timeoutMs)
            : timedOut
              ? timeoutFailureMessage(timeoutMs)
              : aborted
                ? 'Run cancelled'
                : exitCode !== 0
                  ? commandFailureMessage(exitCode)
                  : undefined),
        command,
        cwd,
        argv,
      )
      const failed = Boolean(failure) || exitCode !== 0 || exitCode === null
      resolvePromise({
        ok: !failed,
        output: text,
        ...(failure ? { error: failure } : {}),
        ...(aborted ? { interrupted: true } : {}),
        exitCode,
        durationMs: Date.now() - startedAt,
        metadata: {
          command,
          args: argv,
          exitCode,
          timedOut,
          aborted,
          stalled,
          ...(stalled && stallInfo
            ? { stallQuietMs: stallInfo.quietMs, stallCpuSeconds: stallInfo.cpuSeconds }
            : {}),
          truncated,
          diskFreeBytes: disk.freeBytes,
        },
      })
    }

    const killTree = (): void => {
      if (!child.pid) return
      if (process.platform === 'win32') {
        // 不用 `taskkill /T /F`：它会把用户开着的 Word/Excel 一起强杀（写文档的
        // 命令超时时就会发生）。`killWindowsTree` 先摘掉这些 GUI 应用。
        killWindowsTree(child.pid)
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
    }

    const timer = setTimeout(() => {
      timedOut = true
      killTree()
    }, timeoutMs)
    // 看门狗：只在「跑得够久、且完全没进展」时出手。它救的是「明明卡住了却要等
    // 满 timeoutMs」那一段，不改变任何正常完成命令的行为。
    watch = createStallWatch({
      rootPid: child.pid,
      label: command,
      timeoutMs,
      onStall: (info) => {
        stalled = true
        stallInfo = info
        killTree()
        // 子孙可能仍握着 stdout 管道：给 3 秒收敛窗口，之后无论如何结算。
        if (!settled && !killTimer) killTimer = setTimeout(() => finish(null), 3_000)
      },
    })
    const onAbort = (): void => {
      aborted = true
      killTree()
    }
    signal.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stdout += text
      watch?.noteOutput(text)
      if (stdout.length > MAX_COMMAND_OUTPUT_BYTES * 3) stdout = stdout.slice(-MAX_COMMAND_OUTPUT_BYTES * 3)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stderr += text
      watch?.noteOutput(text)
      if (stderr.length > MAX_COMMAND_OUTPUT_BYTES * 3) stderr = stderr.slice(-MAX_COMMAND_OUTPUT_BYTES * 3)
    })
    child.on('error', (error) =>
      finish(
        null,
        formatSpawnFailure(
          `Failed to start "${command}" (working directory: ${cwd}): ${error.message}`,
          (error as NodeJS.ErrnoException).code,
          shellLineHint(command),
          command,
        ),
      ),
    )
    child.on('close', (code) => finish(code))
  })
}

/**
 * Run a full shell command line inside the workspace. This intentionally
 * supports pipes, redirects, chaining and environment expansion, so it can
 * reach outside the workspace. It is only exposed when the user enables
 * shell mode, and the agent loop is required to ask for approval per call.
 */
export async function runShell(
  root: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  sandbox?: { network: boolean; writableRoots?: string[] } | null,
  shellInterpreter: ShellInterpreter = 'auto',
  scope: CommandScope = {},
): Promise<CommandOutput> {
  const command = typeof args['command'] === 'string' ? args['command'].trim() : ''
  if (!command || command.includes('\0')) throw new Error('command must be a non-empty string')
  const base = await workspaceRoot(root)
  const cwdInput = typeof args['cwd'] === 'string' ? args['cwd'] : '.'
  const cwd = await resolveCommandCwd(base, cwdInput, scope)

  const timeoutMs = Math.min(600_000, Math.max(1_000, Number(args['timeoutMs'] ?? 120_000) || 120_000))
  const sandboxPlan = sandbox
    ? await buildSandboxPlan({
        workspacePath: base,
        cwd,
        command,
        network: sandbox.network,
        ...(sandbox.writableRoots && sandbox.writableRoots.length > 0
          ? { writableRoots: sandbox.writableRoots }
          : {}),
      })
    : null
  if (sandbox && !sandboxPlan) {
    throw new Error(
      'The OS sandbox was requested but is not available. Refusing to run the command unsandboxed.',
    )
  }
  // Sandbox plans bring their own bash; only resolve an interpreter when the
  // command runs directly on the host.
  let launch = sandboxPlan ? null : resolveShellLaunch(shellInterpreter, command)
  // Windows 上 Git Bash 是 `bash -c <整条命令行>`：实测整条命令到 ~8,187 字符就被静默
  // 截断（2026-12-24 cov17：9.4KB 的 heredoc 被砍到 8.1KB，只报 here-document delimited
  // by end-of-file）。超过阈值时把脚本落到临时文件、用 `bash <file>` 跑：内容一字不变，
  // 只是不再挤在 argv 里，跑完删除。cmd.exe 的 8191 字符上限同样存在，但它带自己的
  // 引号规则，目前只给 Git Bash 走这条路。
  let scriptFile: string | null = null
  if (launch && process.platform === 'win32' && command.length > LONG_SHELL_SCRIPT_CHARS) {
    const dir = join(tmpdir(), 'pilot-shell')
    mkdirSync(dir, { recursive: true })
    scriptFile = join(
      dir,
      `run-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sh`,
    )
    writeFileSync(scriptFile, command, 'utf8')
    if (launch.label === 'Git Bash') launch = { ...launch, args: [scriptFile], shell: false }
    else scriptFile = null
  }
  const cleanupScript = (): void => {
    if (!scriptFile) return
    try {
      unlinkSync(scriptFile)
    } catch {
      // best-effort cleanup
    }
  }
  const startedAt = Date.now()
  const disk = await diskSpace(base)

  const env: NodeJS.ProcessEnv = { ...process.env }
  // Git Bash commands no longer run as login shells. Merge the login
  // environment captured once at startup so PATH and other profile additions
  // still apply without paying the profile cost on every command.
  if (launch?.label === 'Git Bash' && process.platform === 'win32') {
    const loginEnv = await gitBashLoginEnvironment(launch.file)
    if (loginEnv) Object.assign(env, loginEnv)
    // The capture can fail (a 5s timeout while the machine is busy starting up),
    // and then PATH carries only the Windows entries: no /usr/bin, so tail, head,
    // grep and sed are all "command not found". This fallback does not depend on
    // the profile and costs one existsSync per candidate directory.
    ensureGitBashToolPath(env, launch.file)
  }
  // BASH_ENV/ENV would make every non-interactive shell source a startup file
  // again, defeating the cached environment.
  delete env['BASH_ENV']
  delete env['ENV']
  env['PILOT_WORKSPACE'] = base
  // Never expose Pilot's own key material to shell commands; project-level
  // variables such as DEEPSEEK_API_KEY remain available for legitimate builds.
  delete env['PILOT_API_KEY']

  return new Promise<CommandOutput>((resolvePromise) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let aborted = false
    /** 看门狗判定「安静地挂住」并提前中止了：不是超时，是没进展。 */
    let stalled = false
    let stallInfo: StallInfo | null = null
    let watch: StallWatch | null = null
    let forceTimer: NodeJS.Timeout | null = null
    let drainTimer: NodeJS.Timeout | null = null
    let child: ChildProcess
    try {
      child = sandboxPlan
        ? spawn(sandboxPlan.file, sandboxPlan.args, {
            cwd: sandboxPlan.cwd,
            env,
            shell: false,
            detached: process.platform !== 'win32',
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn(launch!.file, launch!.args, {
            cwd,
            env,
            shell: launch!.shell,
            detached: process.platform !== 'win32',
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
    } catch (error) {
      cleanupScript()
      resolvePromise({
        ok: false,
        output: '',
        error: `Failed to start shell (working directory: ${cwd}): ${
          error instanceof Error ? error.message : String(error)
        }`,
        exitCode: null,
        durationMs: Date.now() - startedAt,
        metadata: {
          command,
          shell: sandboxPlan?.backend ?? launch?.label ?? 'shell',
          sandbox: sandboxPlan?.display ?? null,
          exitCode: null,
        },
      })
      return
    }

    const finish = (exitCode: number | null, error?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (forceTimer) clearTimeout(forceTimer)
      if (drainTimer) clearTimeout(drainTimer)
      watch?.stop()
      signal.removeEventListener('abort', onAbort)
      const combined = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n')
      const warning = diskWarning(disk)
      // 被用户暂停/停止打断的命令本来就不会有输出，不补「(no output)」占位：
      // 那句话读起来像命令跑完了却没打印任何东西。
      const body = warning
        ? combined
          ? `${combined}\n\n${warning}`
          : warning
        : combined || (aborted ? '' : '(no output)')
      const { text, truncated } = truncateOutput(body)
      const failure = applyCommandContext(
        error ??
          (stalled && stallInfo
            ? stallFailureMessage(stallInfo, timeoutMs)
            : timedOut
              ? timeoutFailureMessage(timeoutMs)
              : aborted
                ? 'Run cancelled'
                : exitCode !== 0
                  ? commandFailureMessage(exitCode)
                  : undefined),
        command,
        cwd,
      )
      const failed = Boolean(failure) || exitCode !== 0 || exitCode === null
      cleanupScript()
      resolvePromise({
        ok: !failed,
        output: text,
        ...(failure ? { error: failure } : {}),
        ...(aborted ? { interrupted: true } : {}),
        exitCode,
        durationMs: Date.now() - startedAt,
        metadata: {
          command,
          shell: sandboxPlan?.backend ?? launch?.label ?? 'shell',
          sandbox: sandboxPlan?.display ?? null,
          exitCode,
          timedOut,
          aborted,
          stalled,
          ...(stalled && stallInfo
            ? { stallQuietMs: stallInfo.quietMs, stallCpuSeconds: stallInfo.cpuSeconds }
            : {}),
          truncated,
          diskFreeBytes: disk.freeBytes,
        },
      })
    }

    const killTree = (): void => {
      if (!child.pid) return
      if (process.platform === 'win32') {
        // Absolute path: the login environment merged into `env` may not
        // include System32, and spawn() resolves against PATH.
        //
        // 先单杀根，再取进程快照把用户开着的 Word/Excel 从待杀树里摘掉：写文档
        // 的命令会把 `WINWORD.EXE` 挂在命令树下面，`/T /F` 会连同用户的其它文档
        // 一起强杀，模型重试一次就是再关一次。任何路径都不再发 `/T`。
        killWindowsTree(child.pid)
        // A launcher process may have exited while its real child lives on.
        // Kill the direct child too; the force timer below guarantees the
        // tool call settles even if the tree cannot be reached.
        try {
          child.kill('SIGKILL')
        } catch {
          // The process is already gone.
        }
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
    }

    /**
     * A timed-out or cancelled command must never leave the agent waiting
     * forever. Give the kill a short grace period, then settle the tool call
     * even if some descendant still holds the stdout/stderr pipes open.
     */
    const forceFinishAfterKill = (): void => {
      if (settled || forceTimer) return
      forceTimer = setTimeout(() => finish(null), 3_000)
      forceTimer.unref?.()
    }

    const timer = setTimeout(() => {
      timedOut = true
      killTree()
      forceFinishAfterKill()
    }, timeoutMs)
    // 看门狗：只在「跑得够久、且完全没进展」时出手。它救的是「明明卡住了却要等
    // 满 timeoutMs」那一段，不改变任何正常完成命令的行为。
    watch = createStallWatch({
      rootPid: child.pid,
      label: command,
      timeoutMs,
      onStall: (info) => {
        stallInfo = info
        stalled = true
        killTree()
        forceFinishAfterKill()
      },
    })
    const onAbort = (): void => {
      aborted = true
      killTree()
      forceFinishAfterKill()
    }
    signal.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stdout += text
      watch?.noteOutput(text)
      if (stdout.length > MAX_COMMAND_OUTPUT_BYTES * 3) {
        stdout = stdout.slice(-MAX_COMMAND_OUTPUT_BYTES * 3)
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stderr += text
      watch?.noteOutput(text)
      if (stderr.length > MAX_COMMAND_OUTPUT_BYTES * 3) {
        stderr = stderr.slice(-MAX_COMMAND_OUTPUT_BYTES * 3)
      }
    })
    child.on('error', (error) =>
      finish(null, `Failed to start shell (working directory: ${cwd}): ${error.message}`),
    )
    // `exit` fires when the shell itself is done. `close` waits for every
    // stdio pipe to close, which a background child can hold open forever
    // (e.g. `server &`). The shell's exit is the command's completion; drain
    // the pipes briefly, then settle instead of hanging the whole agent run.
    child.on('exit', (code) => {
      if (settled) return
      drainTimer = setTimeout(() => finish(code), 500)
      drainTimer.unref?.()
    })
    child.on('close', (code) => finish(code))
  })
}

export async function runGit(
  root: string,
  args: string[],
  signal: AbortSignal,
  scope: CommandScope = {},
): Promise<CommandOutput> {
  return runCommand(root, { command: 'git', args, timeoutMs: 30_000 }, signal, scope)
}

export async function gitStatus(
  root: string,
  signal: AbortSignal,
  scope: CommandScope = {},
): Promise<string> {
  const branch = await runGit(root, ['branch', '--show-current'], signal, scope)
  const status = await runGit(root, ['status', '--porcelain=v1', '-b'], signal, scope)
  return `${branch.output}\n${status.output}`.trim()
}

export async function gitDiff(
  root: string,
  options: { path?: string; staged?: boolean; stat?: boolean },
  signal: AbortSignal,
  scope: CommandScope = {},
): Promise<string> {
  const args = ['diff', '--no-color']
  if (options.staged) args.push('--cached')
  if (options.stat) args.push('--stat')
  if (options.path) args.push('--', String(options.path))
  const result = await runGit(root, args, signal, scope)
  return result.output
}

export async function gitLog(
  root: string,
  options: { limit?: number; path?: string },
  signal: AbortSignal,
  scope: CommandScope = {},
): Promise<string> {
  const args = ['log', `-${Math.min(50, Math.max(1, Number(options.limit ?? 20) || 20))}`, '--date=short', '--pretty=format:%h %ad %an: %s']
  if (options.path) args.push('--', String(options.path))
  const result = await runGit(root, args, signal, scope)
  return result.output
}

// 进程与命令执行工具：一次性命令、shell、长驻进程。
// 工具定义与执行放在一起：改一个工具只动这一个文件。
import { realpath } from 'node:fs/promises'
import type { AgentToolDefinition, ToolResult } from '../../../shared/types'
import { runCommand, runShell } from '../../workspace'
import { RUN_COMMAND, RUN_SHELL, START_PROCESS, READ_PROCESS_OUTPUT, STOP_PROCESS, LIST_PROCESSES, RUN_SHELL_DESCRIPTION } from './spec'
import type { ToolHost } from './spec'
import { commandBase, requireOwnCommand, requireOwnWorkspace } from '../workspace-boundary'

/**
 * 命令类工具共同的边界检查：cwd（含相对跳转与它的真实路径）不能是另一个工作区，
 * 命令串里不能点名别的注册工作区。一次性命令与长驻进程走同一道。
 */
async function guardCommand(host: ToolHost, args: Record<string, unknown>): Promise<void> {
  requireOwnWorkspace(host, args['cwd'], 'cwd')
  const base = commandBase(host, args['cwd'])
  requireOwnCommand(host, args['command'], '这条命令', base)
  const extra = args['args']
  if (Array.isArray(extra)) {
    for (const item of extra) requireOwnWorkspace(host, item, '命令参数里的路径')
  }
  // cwd 存在时按真实路径再判一次：符号链接可能把本工作区里的名字指到别的工作区。
  const real = await realpath(base).catch(() => null)
  if (real) requireOwnWorkspace(host, real, 'cwd')
}

export const shellTools: AgentToolDefinition[] = [
{
    name: RUN_COMMAND,
    description:
      'Run one program in the workspace without a shell; pass argv separately, e.g. command "node", args ["--test", "test/a.test.mjs"]. node --test takes no directory: pass ["--test"] alone or a file path. On Windows, package-manager .cmd shims (npm/pnpm/npx/yarn) are resolved for you, but POSIX-only commands (ls, cat, find, head, tail) are not programs there: put those in run_shell. cwd defaults to workspace root; executable and cwd may be outside it, private credential paths stay refused. Prefer the narrowest check, not a full suite. A full shell line — anything with a pipe, &&, ; or redirection — is a run_shell call: this tool spawns a single program, so it refuses such a line without running anything.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Executable name, or an absolute path (inside or outside the workspace).' },
        args: { type: 'array', items: { type: 'string' } },
        cwd: { type: 'string', description: 'Working directory: relative to the workspace root, or absolute.' },
        timeoutMs: { type: 'number', description: 'Default 120000, max 600000.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    risk: 'exec',
    source: 'builtin',
  },
{
    name: RUN_SHELL,
    description: RUN_SHELL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Complete command line, for example "npm test -- --run" or "git diff | head -80".',
        },
        cwd: { type: 'string', description: 'Working directory: relative to the workspace root, or absolute.' },
        timeoutMs: { type: 'number', description: 'Default 120000, max 600000.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    risk: 'exec',
    source: 'builtin',
    alwaysAsk: true,
  },
{
    name: START_PROCESS,
    description:
      'Start a long-lived program in the workspace (dev server, watcher, Electron shell, app preview) and keep it running. The process lives as long as Pilot, not as long as this turn: finishing, pausing, failing or being interrupted does not stop it, and up to 8 such processes may run at once across the whole Pilot. Pass readyPattern (regex matched against output), readyUrl, or port (localhost HTTP probe) to wait until the app is actually serving; a probe port that already has a listener is refused before launch (the probe would otherwise report ready from the old process). Pass env for extra environment variables: use it to give an app a test database or to launch a second Pilot with its own PILOT_USER_DATA_DIR. Pilot always removes its own PILOT_API_KEY from the child environment. The user sees every running process in the bar above the chat and can close one by hand; when that happens you are told before your next step or at the start of the next turn. When you add --remote-debugging-port to a Chromium/Electron app, app_targets and app_control can then inspect and drive it. Use run_command for one-shot commands; do not use this for tests or builds. Returns a processId used by read_process_output and stop_process.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Executable name, or an absolute path (inside or outside the workspace).' },
        args: { type: 'array', items: { type: 'string' } },
        cwd: { type: 'string', description: 'Working directory: relative to the workspace root, or absolute; defaults to the workspace root.' },
        label: { type: 'string', description: 'Short human-readable name for this process.' },
        readyPattern: {
          type: 'string',
          description: 'Regular expression; startup is considered ready when output matches.',
        },
        readyUrl: {
          type: 'string',
          description: 'Localhost http(s) URL to probe until it responds. Refused before launch when its port already has a listener.'
        },
        port: {
          type: 'number',
          description: 'Localhost port to probe until it accepts HTTP. Refused before launch when the port already has a listener.',
        },
        waitMs: {
          type: 'number',
          description: 'How long to wait for readiness or an early crash, 0-20000. Default 4200 when a signal is given.',
        },
        env: {
          type: 'object',
          description:
            'Extra environment variables for the child process. Keys must be valid variable names; values are strings. PILOT_API_KEY is always removed.',
          additionalProperties: { type: 'string' },
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    risk: 'exec',
    source: 'builtin',
  },
{
    name: READ_PROCESS_OUTPUT,
    description:
      'Read the most recent output of a process started with start_process. Returns running/exited status, pid, uptime and the last tailLines lines (default 120). Read it after the app has been running or after a request to check for runtime errors.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Process id from start_process, e.g. proc-1.' },
        tailLines: { type: 'number', description: 'Lines of recent output, 1-1000.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    risk: 'read',
    source: 'builtin',
  },
{
    name: STOP_PROCESS,
    description:
      'Stop a process started with start_process, including its child process tree. Returns the final output. A finished turn never stops processes for you: leaving a server running is the normal end state, so only stop one when it is genuinely no longer needed or the user asks. It is stopped automatically when Pilot exits.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    risk: 'exec',
    source: 'builtin',
  },
{
    name: LIST_PROCESSES,
    description:
      'List the long-lived processes started in this session, with status and command line. They outlive the turn that started them.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    risk: 'read',
    source: 'builtin',
  },
]

/** 进程与命令执行工具：一次性命令、shell、长驻进程。 返回 null 表示本域没有这个工具。 */
export async function runShellTool(
  name: string,
  args: Record<string, unknown>,
  host: ToolHost,
  signal: AbortSignal,
): Promise<ToolResult | null> {
  if (name === RUN_COMMAND) {
  {
        await guardCommand(host, args)
        const result = await runCommand(host.root, args, signal, {
          fullAutonomy: host.fullAutonomy === true,
        })
        return {
          ok: result.ok,
          output: result.output,
          ...(result.error ? { error: result.error } : {}),
          ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
          ...(result.interrupted ? { interrupted: true } : {}),
          metadata: result.metadata,
        }
      }
  }
  if (name === RUN_SHELL) {
  {
        await guardCommand(host, args)
        const result = await runShell(
          host.root,
          args,
          signal,
          host.sandbox ?? null,
          host.shellInterpreter ?? 'auto',
          { fullAutonomy: host.fullAutonomy === true },
        )
        return {
          ok: result.ok,
          output: result.output,
          ...(result.error ? { error: result.error } : {}),
          ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
          ...(result.interrupted ? { interrupted: true } : {}),
          metadata: result.metadata,
        }
      }
  }
  if (name === START_PROCESS) {
  {
        if (!host.processes) throw new Error('Long-lived processes are not available in this context')
        await guardCommand(host, args)
        return host.processes.start(
          host.root,
          args,
          { fullAutonomy: host.fullAutonomy === true },
          { sessionId: host.sessionId },
        )
      }
  }
  if (name === READ_PROCESS_OUTPUT) {
  {
        if (!host.processes) throw new Error('Long-lived processes are not available in this context')
        return host.processes.read(args, host.sessionId)
      }
  }
  if (name === STOP_PROCESS) {
  {
        if (!host.processes) throw new Error('Long-lived processes are not available in this context')
        return host.processes.stop(args, host.sessionId)
      }
  }
  if (name === LIST_PROCESSES) {
  {
        if (!host.processes) throw new Error('Long-lived processes are not available in this context')
        return host.processes.list(host.sessionId)
      }
  }
  return null
}

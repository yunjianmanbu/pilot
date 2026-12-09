// 进程与命令执行工具：一次性命令、shell、长驻进程。
// 工具定义与执行放在一起：改一个工具只动这一个文件。
import type { AgentToolDefinition, ToolResult } from '../../../shared/types'
import { runCommand, runShell } from '../../workspace'
import { RUN_COMMAND, RUN_SHELL, START_PROCESS, READ_PROCESS_OUTPUT, STOP_PROCESS, LIST_PROCESSES, RUN_SHELL_DESCRIPTION } from './spec'
import type { ToolHost } from './spec'

export const shellTools: AgentToolDefinition[] = [
{
    name: RUN_COMMAND,
    description:
      'Run a program inside the workspace without a shell. Pass argv separately, for example command "npm", args ["test"]. cwd defaults to the workspace root. The executable and the cwd may point outside the workspace (a system node, an EXCEL.EXE, another repository); private credential paths are still refused. Prefer the narrowest check that proves your change (one test file, tsc, a linter) over a full suite.',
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
      'Start a long-lived program in the workspace (dev server, watcher, Electron shell, app preview) and keep it running. The process lives as long as Pilot, not as long as this turn: finishing, pausing, failing or being interrupted does not stop it, and up to 8 such processes may run at once across the whole Pilot. Pass readyPattern (regex matched against output), readyUrl, or port (localhost HTTP probe) to wait until the app is actually serving. Pass env for extra environment variables: use it to give an app a test database or to launch a second Pilot with its own PILOT_USER_DATA_DIR. Pilot always removes its own PILOT_API_KEY from the child environment. The user sees every running process in the bar above the chat and can close one by hand; when that happens you are told before your next step or at the start of the next turn. When you add --remote-debugging-port to a Chromium/Electron app, app_targets and app_control can then inspect and drive it. Use run_command for one-shot commands; do not use this for tests or builds. Returns a processId used by read_process_output and stop_process.',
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
          description: 'Localhost http(s) URL to probe until it responds.',
        },
        port: { type: 'number', description: 'Localhost port to probe until it accepts HTTP.' },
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

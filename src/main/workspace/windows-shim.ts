// Windows `.cmd` / `.bat` shims (npm, pnpm, npx, yarn…) resolved for spawn.
//
// Both run_command and start_process spawn with `shell:false`, and Node cannot
// execute a `.cmd` shim that way: a bare `npm` fails with ENOENT/EINVAL even
// though it is installed. A recorded run (cov9 epic/fx-ledger) spent a tool
// error on exactly that. Resolving the shim and quoting every argument through
// cmd.exe keeps the argv contract (no shell metacharacters reach the command
// line) while letting the launcher run.
import { spawn } from 'node:child_process'

export interface ShimLaunch {
  file: string
  args: string[]
  /**
   * Arguments are passed through verbatim: Node's own quoting turns the inner
   * double quotes into `\"`, which cmd.exe does not understand, and the shim
   * then fails with “the system cannot find the path specified”. Verified on
   * Windows: `/d /s /c ""<shim>" "<arg>"…"` only works verbatim.
   */
  windowsVerbatimArguments: boolean
}

function quoteCmd(value: string): string {
  return `"${value}"`
}

/** Arguments that cmd.exe would re-interpret inside quotes stay out of the shim path. */
export function shimSafeArguments(argv: readonly string[]): boolean {
  return argv.every((arg) => !/["\r\n%]/.test(arg))
}

/** `where <command>` results, empty when the lookup is not allowed or fails. */
export function whereAll(command: string): Promise<string[]> {
  return new Promise((resolvePromise) => {
    if (!/^[A-Za-z0-9_.-]+$/.test(command)) {
      resolvePromise([])
      return
    }
    let output = ''
    const child = spawn('where', [command], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })
    child.on('error', () => resolvePromise([]))
    child.on('close', (code) => {
      if (code !== 0) {
        resolvePromise([])
        return
      }
      resolvePromise(
        output
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      )
    })
  })
}

/**
 * Resolve a bare Windows command to its `.cmd`/`.bat` shim and run it through
 * cmd.exe with every argument quoted. Returns null when that does not apply
 * (other platforms, explicit paths, unsafe arguments, no shim installed).
 */
export async function resolveShimLaunch(
  command: string,
  argv: readonly string[],
): Promise<ShimLaunch | null> {
  if (process.platform !== 'win32') return null
  if (command.includes('/') || command.includes('\\')) return null
  if (!shimSafeArguments(argv)) return null
  const hits = await whereAll(command)
  const shim = hits.find((hit) => /\.(?:cmd|bat)$/i.test(hit))
  if (!shim) return null
  const line = [shim, ...argv].map(quoteCmd).join(' ')
  return {
    file: process.env['ComSpec'] ?? 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  }
}

/**
 * Windows 进程表读取（只读）：给更新前的清理范围预演提供输入。
 *
 * 用 PowerShell 的 `Get-CimInstance Win32_Process` 而不是 `tasklist`，是因为只有它
 * 能给出 `ExecutablePath`——判据本身是路径字符串前缀，没有路径就没法预演。
 * 超时刻意压到 4 秒：这段调用发生在用户点「重启并安装」之后、安装器启动之前，
 * 卡住就等于让更新卡住；枚举失败时调用方静默跳过，不影响更新本身。
 */
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parseProcessTable, type ProcessEntry } from './kill-scope'

const POWERSHELL_TIMEOUT_MS = 4000
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024
const QUERY =
  'Get-CimInstance Win32_Process | Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress'

/** 当前机器上的进程表；非 Windows 返回空数组。失败抛错，调用方决定是否吞掉。 */
export async function listWindowsProcesses(): Promise<ProcessEntry[]> {
  if (process.platform !== 'win32') return []
  const powershell = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  const { stdout } = await promisify(execFile)(
    powershell,
    ['-NoProfile', '-NonInteractive', '-Command', QUERY],
    { timeout: POWERSHELL_TIMEOUT_MS, windowsHide: true, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8' },
  )
  return parseProcessTable(stdout)
}

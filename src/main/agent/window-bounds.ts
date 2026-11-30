import { runCommand } from '../workspace'

/**
 * 原生窗口几何。
 *
 * desktopCapturer 只返回窗口标题和 id，不返回位置与尺寸，模型只好把截图坐标
 * 手算成屏幕坐标（工作日志那次会话里错了两次）。id 里的第二段就是 HWND，
 * 因此可以直接问 Win32 要矩形，再和截图像素一起给模型一个确定的换算比例。
 */

export interface WindowBounds {
  left: number
  top: number
  width: number
  height: number
  visible: boolean
  minimized: boolean
}

/** "window:12345:0" -> 12345（HWND 的十进制表示）。 */
export function windowHandleFromSourceId(id: string): number | null {
  const match = /^window:(\d+):/i.exec(id.trim())
  if (!match) return null
  const handle = Number(match[1])
  return Number.isSafeInteger(handle) && handle > 0 ? handle : null
}

const SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class PilotWindowBounds {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
'@
[void][PilotWindowBounds]::SetProcessDPIAware()
$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PAYLOAD__')) | ConvertFrom-Json
$items = @()
foreach ($entry in $payload) {
  $hwnd = [IntPtr][int64]$entry.handle
  if ($hwnd -eq [IntPtr]::Zero) { continue }
  $rect = New-Object PilotWindowBounds+RECT
  if ([PilotWindowBounds]::GetWindowRect($hwnd, [ref]$rect)) {
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
    if ($width -gt 0 -and $height -gt 0) {
      $items += [pscustomobject]@{
        id = [string]$entry.id
        left = $rect.Left
        top = $rect.Top
        width = $width
        height = $height
        visible = [bool][PilotWindowBounds]::IsWindowVisible($hwnd)
        minimized = [bool][PilotWindowBounds]::IsIconic($hwnd)
      }
    }
  }
}
@{ windows = @($items) } | ConvertTo-Json -Compress -Depth 4
`

function buildScript(payload: Array<{ id: string; handle: number }>): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
  return SCRIPT.replace('__PAYLOAD__', encoded)
}

function asInteger(value: unknown): number | undefined {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.round(parsed) : undefined
}

/**
 * 一次 PowerShell 调用取多个窗口的矩形（每窗口一次进程会把 4 个窗口变成 4 次
 * 冷启动，Windows 上单次约 300ms）。任何失败都返回空表：几何是辅助信息，
 * 不能让 list_windows 或截图因此失败。
 */
export async function readWindowBounds(
  root: string,
  sourceIds: string[],
  signal?: AbortSignal,
): Promise<Map<string, WindowBounds>> {
  const result = new Map<string, WindowBounds>()
  if (process.platform !== 'win32') return result
  const payload: Array<{ id: string; handle: number }> = []
  for (const id of sourceIds) {
    const handle = windowHandleFromSourceId(id)
    if (handle !== null) payload.push({ id, handle })
  }
  if (payload.length === 0) return result

  const controller = new AbortController()
  const forward = (): void => controller.abort()
  if (signal) {
    if (signal.aborted) return result
    signal.addEventListener('abort', forward, { once: true })
  }
  try {
    const output = await runCommand(
      root,
      {
        command: 'powershell',
        args: ['-NoProfile', '-NonInteractive', '-Command', buildScript(payload)],
        timeoutMs: 8_000,
      },
      controller.signal,
    )
    if (!output.ok) return result
    const line = output.output
      .trim()
      .split(/\r?\n/)
      .filter((entry) => entry.trim().startsWith('{'))
      .at(-1)
    if (!line) return result
    const parsed = JSON.parse(line) as { windows?: unknown }
    const rows = Array.isArray(parsed.windows) ? parsed.windows : []
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const item = row as Record<string, unknown>
      const id = typeof item['id'] === 'string' ? item['id'] : ''
      const left = asInteger(item['left'])
      const top = asInteger(item['top'])
      const width = asInteger(item['width'])
      const height = asInteger(item['height'])
      if (!id || left === undefined || top === undefined) continue
      if (!width || !height) continue
      result.set(id, {
        left,
        top,
        width,
        height,
        visible: item['visible'] !== false,
        minimized: item['minimized'] === true,
      })
    }
    return result
  } catch {
    return result
  } finally {
    signal?.removeEventListener('abort', forward)
  }
}

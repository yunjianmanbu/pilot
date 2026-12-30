// 远程桌面插件（`remote-desktop`）的两个宿主能力：
// - `host.screen.capture`：用 Electron 的 desktopCapturer 抓主屏，压成 JPEG data URL；
// - `host.input`：把鼠标点击与键盘事件注入到本机（Windows 用常驻 PowerShell，
//   macOS 用 osascript / JXA）。
//
// 为什么要宿主来做：desktopCapturer 只在主进程可用，屏幕录制权限也归属
// Electron app；插件是 node 子进程，做不了这两件事。输入注入按平台分派，
// 由主进程统一维护常驻进程，避免每点一下都起一个 PowerShell。
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clipboard, desktopCapturer, nativeImage, screen, systemPreferences } from 'electron'
import type { PluginInputEvent, PluginScreenRequest, PluginScreenResult } from './runtime'
import { describeScreenCaptureFailure, parseIoregScreenLocked } from './screen-diagnosis'
import { MAC_FLAG_COMMAND, MAC_INPUT_SCRIPT, planMacInput } from './host-desktop-mac'
import { captureViaSessionProxy, inputViaSessionProxy, sessionProxyStatus } from './mac-session-proxy'
import { frameFingerprint, nextEncodeStep, planCapture, type CapturePlan, type EncodeStep } from './host-desktop-frame'
import { diffTileIndexes, planTileGrid, tileRect, type TileGrid } from '../../shared/remote-desktop-tiles'
import { SCREEN_LOCKED_MARKER } from '../../shared/remote-desktop-lock'
import type { RemoteDesktopTile, RemoteDesktopTiles } from '../../shared/types'

/**
 * 一帧 JPEG data URL 的字符上限。
 *
 * 中继一帧 1MB（`shared/bridge.ts` 的 BRIDGE_MAX_FRAME_BYTES），加密后还要
 * 加信封，所以画面本身留 700K 字符；超了就让调用方调低 maxWidth / quality。
 */
export const MAX_DESKTOP_FRAME_CHARS = 700_000

/**
 * 上次成功返回的帧：下一次请求带同一个 frameId 时只回「没变」，不再重传图像；
 * 内容变了但尺寸/质量没变时，用缓存的像素做分块差分，只回变化的块。
 */
let lastFrame: {
  frameId: string
  width: number
  height: number
  quality: number
  /** 未降级抓取时的网格与原始像素；预算降级后置空（此时不能差分）。 */
  grid: TileGrid | null
  pixels: Buffer | null
} | null = null

/** 变化块占比超过这个比例就整帧重传：每块 JPEG 都有独立头部，碎块太多不如整帧。 */
export const TILE_UPDATE_MAX_RATIO = 0.55

/** 抓一次主屏画面。`width/height` 是图像像素（物理像素，受 maxWidth 限制），`screenWidth/screenHeight` 是逻辑屏幕尺寸。 */
export async function captureHostScreen(request: PluginScreenRequest): Promise<PluginScreenResult> {
  const display = screen.getPrimaryDisplay()
  const screenWidth = Math.max(1, Math.round(display.size.width))
  const screenHeight = Math.max(1, Math.round(display.size.height))
  const scaleFactor = display.scaleFactor || 1
  const plan = planCapture({
    displayWidth: screenWidth,
    displayHeight: screenHeight,
    scaleFactor,
    maxWidth: request.maxWidth,
    quality: request.quality,
  })
  // Electron 在无源可抓时只会抛 `Failed to get sources.`，锁屏、没授权、登录窗口长得一样；
  // macOS 上再走一次系统自带的 screencapture 兜底，两条都拿不到才报诊断提示。
  const thumbnail = await captureThumbnail(display.id, plan)
  if (!thumbnail) throw new Error(await captureFailureMessage())
  // 锁屏时画面由登录窗口会话代理给出（proxyFrameActive）说明输入也能走同一条路；画面来自用户
  // 会话而屏幕锁着，说明那台电脑没装代理——这份锁屏画面能看不能点，要让控制端知道。
  const lockState = (await screenLockedCached())
    ? { locked: true, lockedInput: proxyFrameActive }
    : {}
  const size = thumbnail.getSize()
  const pixels = thumbnail.toBitmap()
  const frameId = frameFingerprint(pixels, `${size.width}x${size.height}@${plan.quality}`)
  const sinceId = typeof request.sinceId === 'string' ? request.sinceId.slice(0, 64) : ''
  if (sinceId && lastFrame && sinceId === frameId && lastFrame.frameId === frameId) {
    return {
      dataUrl: '',
      width: lastFrame.width,
      height: lastFrame.height,
      screenWidth,
      screenHeight,
      scaleFactor,
      frameId,
      ...lockState,
      unchanged: true,
    }
  }
  const grid = planTileGrid(size.width, size.height)
  // 控制端带回来的 sinceId 正是上次发出的那帧、尺寸与质量又没变：可以只发变化的块。
  const tiles =
    sinceId && lastFrame && sinceId === lastFrame.frameId && lastFrame.quality === plan.quality
      ? encodeTileUpdate(thumbnail, pixels, grid, plan.quality, lastFrame)
      : null
  if (tiles) {
    lastFrame = {
      frameId,
      width: size.width,
      height: size.height,
      quality: plan.quality,
      grid,
      pixels,
    }
    return {
      dataUrl: '',
      width: size.width,
      height: size.height,
      screenWidth,
      screenHeight,
      scaleFactor,
      frameId,
      ...lockState,
      unchanged: false,
      tiles,
    }
  }
  const encoded = encodeWithinBudget(thumbnail, plan.quality)
  const sameSize = encoded.width === size.width && encoded.height === size.height
  lastFrame = {
    frameId,
    width: encoded.width,
    height: encoded.height,
    quality: plan.quality,
    // 预算降级会缩尺寸/降质量，像素与输出尺寸不再一一对应，下一次不能拿它差分。
    grid: sameSize ? grid : null,
    pixels: sameSize ? pixels : null,
  }
  return {
    dataUrl: encoded.dataUrl,
    width: encoded.width,
    height: encoded.height,
    screenWidth,
    screenHeight,
    scaleFactor,
    frameId,
    ...lockState,
    unchanged: false,
  }
}

/**
 * 与上一帧逐块比较，把变化的块编码后返回；不能差分（尺寸/质量变了、缓存缺失）、
 * 没有变化、变化块过多或总字符超出单帧预算时返回 null，由调用方回退整帧。
 */
function encodeTileUpdate(
  thumbnail: Electron.NativeImage,
  pixels: Buffer,
  grid: TileGrid,
  quality: number,
  previous: { width: number; height: number; grid: TileGrid | null; pixels: Buffer | null },
): RemoteDesktopTiles | null {
  if (!previous.pixels || !previous.grid) return null
  if (previous.width !== grid.width || previous.height !== grid.height) return null
  if (previous.grid.cols !== grid.cols || previous.grid.rows !== grid.rows) return null
  if (previous.pixels.length !== pixels.length) return null
  const changed = diffTileIndexes(previous.pixels, pixels, grid)
  if (!changed || changed.length === 0) return null
  if (changed.length > Math.floor(grid.cols * grid.rows * TILE_UPDATE_MAX_RATIO)) return null
  const items: RemoteDesktopTile[] = []
  let chars = 260
  for (const index of changed) {
    const rect = tileRect(grid, index)
    const tile = thumbnail.crop(rect)
    const tileSize = tile.getSize()
    if (tileSize.width !== rect.width || tileSize.height !== rect.height) return null
    const dataUrl = `data:image/jpeg;base64,${tile.toJPEG(quality).toString('base64')}`
    chars += dataUrl.length + 160
    if (chars > MAX_DESKTOP_FRAME_CHARS) return null
    items.push({ index, x: rect.x, y: rect.y, width: rect.width, height: rect.height, dataUrl })
  }
  if (items.length === 0) return null
  return { cols: grid.cols, rows: grid.rows, width: grid.width, height: grid.height, items }
}

/**
 * 在单帧字符预算内编码：超了先降 JPEG 质量、再缩尺寸，而不是把「画面太大」抛给用户。
 * 预算按 dataUrl.length 算（base64 后约是 JPEG 字节数的 4/3）。
 */
function encodeWithinBudget(
  thumbnail: Electron.NativeImage,
  startQuality: number,
): { dataUrl: string; width: number; height: number } {
  const size = thumbnail.getSize()
  let current = thumbnail
  let step: EncodeStep = { width: size.width, height: size.height, quality: startQuality }
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const dataUrl = `data:image/jpeg;base64,${current.toJPEG(step.quality).toString('base64')}`
    if (dataUrl.length <= MAX_DESKTOP_FRAME_CHARS) return { dataUrl, width: step.width, height: step.height }
    const next = nextEncodeStep(step, startQuality)
    if (!next) {
      throw new Error(`画面太大（${Math.round(dataUrl.length / 1024)}KB），请调低 maxWidth 或 quality 再试`)
    }
    current = current.resize({ width: next.width, height: next.height, quality: 'good' })
    step = next
  }
  throw new Error('画面太大：已经降到最低画质仍超出单帧预算，请调低 maxWidth 或 quality 再试')
}

/** 当前锁屏画面是登录窗口会话代理给的：这时输入也得走代理，JXA 的 CGEvent 进不了登录窗口。 */
let proxyFrameActive = false

/**
 * 锁屏判定的缓存时长。
 *
 * `ioreg` 每次都要起一个子进程，而鼠标移动每秒能来几十条；锁屏状态不会在几十毫秒里
 * 变来变去，所以缓存两秒。解锁后最多两秒内会被当成还锁着，点一下就恢复。
 */
const LOCK_STATE_TTL_MS = 2_000
let lockStateCache: { at: number; locked: boolean } | null = null

/** 带缓存地读锁屏状态；非 macOS 恒为 false，不起子进程。 */
async function screenLockedCached(): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  const now = Date.now()
  if (lockStateCache && now - lockStateCache.at < LOCK_STATE_TTL_MS) return lockStateCache.locked
  const locked = await screenLockedNow()
  lockStateCache = { at: now, locked }
  return locked
}

/**
 * 抓一帧主屏：先 desktopCapturer；macOS 上拿不到源时依次退两步——系统自带的
 * screencapture，以及「登录窗口会话代理」（同一份 Pilot 可执行文件带 `--session-proxy`
 * 在登录窗口会话里起的实例，锁屏时只有它拿得到画面）。都拿不到返回 null，由调用方给出诊断提示。
 */
async function captureThumbnail(displayId: number, plan: CapturePlan): Promise<Electron.NativeImage | null> {
  // 锁屏时画面与输入都只能走登录窗口会话代理：有的 macOS 版本上 desktopCapturer 仍能
  // 截到锁屏画面，但用户会话里的 CGEvent 进不了登录窗口——那份画面能看不能点。所以锁屏
  // 时先问代理：代理给了画面，输入也就跟着走代理（proxyFrameActive）。
  const locked = await screenLockedCached()
  if (locked) {
    const proxied = await captureMacScreenViaProxy(plan.targetWidth, plan.quality)
    if (proxied) {
      proxyFrameActive = true
      return proxied
    }
  }
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: plan.targetWidth, height: plan.targetHeight },
      fetchWindowIcons: false,
    })
    const source = sources.find((item) => item.display_id === String(displayId)) ?? sources[0]
    if (source && !source.thumbnail.isEmpty()) {
      proxyFrameActive = false
      return source.thumbnail
    }
  } catch {
    // 错误信息分不出原因，落到下面的兜底与诊断。
  }
  if (process.platform !== 'darwin') return null
  const direct = await captureMacScreen(plan.targetWidth)
  if (direct) {
    proxyFrameActive = false
    return direct
  }
  if (!locked) {
    const proxied = await captureMacScreenViaProxy(plan.targetWidth, plan.quality)
    if (proxied) {
      proxyFrameActive = true
      return proxied
    }
  }
  return null
}

/** 经登录窗口会话代理抓屏（macOS、锁屏时用）。拿不到就返回 null，不影响原来的诊断。 */
async function captureMacScreenViaProxy(
  targetWidth: number,
  quality: number,
): Promise<Electron.NativeImage | null> {
  const frame = await captureViaSessionProxy(targetWidth, quality)
  if (!frame) return null
  const image = nativeImage.createFromBuffer(frame.jpeg)
  if (image.isEmpty()) return null
  const size = image.getSize()
  if (size.width <= 0 || size.height <= 0) return null
  return size.width > targetWidth ? image.resize({ width: targetWidth }) : image
}

/**
 * macOS 兜底抓屏：`screencapture -x -m` 把主屏存成一张 JPEG 再读回来。只在 desktopCapturer
 * 失败后走，正常路径不多跑子进程；整屏物理像素按目标宽度缩小，才和 desktopCapturer
 * 那一路的尺寸（分块差分要对得上）一致。
 */
async function captureMacScreen(targetWidth: number): Promise<Electron.NativeImage | null> {
  const file = join(tmpdir(), `pilot-screen-${process.pid}-${Date.now()}.jpg`)
  try {
    const result = await runProcess('/usr/sbin/screencapture', ['-x', '-m', '-t', 'jpg', file])
    if (result.code !== 0) return null
    const image = nativeImage.createFromPath(file)
    if (image.isEmpty()) return null
    const size = image.getSize()
    if (size.width <= 0 || size.height <= 0) return null
    return size.width > targetWidth ? image.resize({ width: targetWidth }) : image
  } catch {
    return null
  } finally {
    await rm(file, { force: true }).catch(() => undefined)
  }
}

/**
 * macOS 的「辅助功能」授权：没有它，JXA 的 CGEventPost 会被系统静默丢弃（不报错、点击没反应），
 * 所以注入前先问一次。非 macOS 或读不到时按「有授权」处理，不拦本来能用的注入。
 */
function accessibilityTrusted(): boolean {
  if (process.platform !== 'darwin') return true
  try {
    return systemPreferences.isTrustedAccessibilityClient(false)
  } catch {
    return true
  }
}

/** macOS 的屏幕录制授权状态；非 macOS 或读不到时为 undefined。 */
function screenPermissionNow(): string | undefined {
  if (process.platform !== 'darwin') return undefined
  try {
    return systemPreferences.getMediaAccessStatus('screen')
  } catch {
    return undefined
  }
}

/** 抓屏失败时说清是哪一种：代理在跑的锁屏、授权没生效、锁屏，依次判断。 */
async function captureFailureMessage(): Promise<string> {
  const screenPermission = screenPermissionNow()
  const locked = await screenLockedNow()
  let proxy: 'ready' | 'missing' | undefined
  if (process.platform === 'darwin') {
    const status = await sessionProxyStatus().catch(() => null)
    proxy = status?.supported ? (status.state === 'ready' ? 'ready' : 'missing') : undefined
  }
  return describeScreenCaptureFailure({
    locked,
    platform: process.platform,
    screenPermission,
    ...(proxy ? { proxy } : {}),
  })
}

async function screenLockedNow(): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  try {
    const result = await runProcess('ioreg', ['-n', 'Root', '-d1'])
    return parseIoregScreenLocked(result.stdout)
  } catch {
    return false
  }
}

/** 往本机注入一次输入。坐标以逻辑屏幕尺寸（captureHostScreen 返回的那组）为准。 */
export async function injectHostInput(event: PluginInputEvent): Promise<{ ok: boolean }> {
  if (process.platform === 'win32') return injectWindows(event)
  if (process.platform === 'darwin') return injectMac(event)
  throw new Error('当前系统暂不支持远程输入注入')
}

// ---------------------------------------------------------------------------
// Windows：常驻 PowerShell 进程（Add-Type 声明 user32），从 stdin 收一行 JSON、
// stdout 回一行 JSON。进程惰性创建，失败后下次调用重建。
// ---------------------------------------------------------------------------

const WIN_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class PilotDeskInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  // data 用 int：滚轮量要能传负数（DWORD 位模式由运行时原样传递）。
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
}
"@
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  try {
    $e = $line | ConvertFrom-Json
    $action = [string]$e.action
    if ($action -eq 'click' -or $action -eq 'move') {
      [void][PilotDeskInput]::SetCursorPos([int]$e.x, [int]$e.y)
      if ($action -eq 'click') {
        Start-Sleep -Milliseconds 20
        if ([string]$e.button -eq 'right') {
          [PilotDeskInput]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero)
          Start-Sleep -Milliseconds 30
          [PilotDeskInput]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)
        } else {
          [PilotDeskInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
          Start-Sleep -Milliseconds 30
          [PilotDeskInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
        }
      }
      [Console]::Out.WriteLine('{"ok":true}')
    } elseif ($action -eq 'wheel') {
      [void][PilotDeskInput]::SetCursorPos([int]$e.x, [int]$e.y)
      Start-Sleep -Milliseconds 10
      # 协议里正数表示内容向上/向左移（浏览器 deltaY/deltaX 同向），Windows 的 WHEEL 正数反之。
      $up = -[int]$e.deltaY
      $side = -[int]$e.deltaX
      if ($up -ne 0) { [PilotDeskInput]::mouse_event(0x0800, 0, 0, $up, [UIntPtr]::Zero) }
      if ($side -ne 0) { [PilotDeskInput]::mouse_event(0x1000, 0, 0, $side, [UIntPtr]::Zero) }
      [Console]::Out.WriteLine('{"ok":true}')
    } elseif ($action -eq 'sendkeys') {
      [System.Windows.Forms.SendKeys]::SendWait([string]$e.send)
      [Console]::Out.WriteLine('{"ok":true}')
    } else {
      [Console]::Out.WriteLine('{"ok":false,"error":"unsupported action"}')
    }
  } catch {
    $msg = $_.Exception.Message -replace '["\\]', "'"
    [Console]::Out.WriteLine('{"ok":false,"error":"' + $msg + '"}')
  }
}
`

let winInput: ChildProcessWithoutNullStreams | null = null
let winQueue: Promise<unknown> = Promise.resolve()

function winProcess(): ChildProcessWithoutNullStreams {
  if (winInput && winInput.exitCode === null && !winInput.killed) return winInput
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  child.once('exit', () => {
    if (winInput === child) winInput = null
  })
  child.stderr.on('data', () => undefined)
  winInput = child
  return child
}

function winSend(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = winProcess()
    let buffer = ''
    const cleanup = (): void => {
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('exit', onExit)
    }
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('utf8')
      const index = buffer.indexOf('\n')
      if (index === -1) return
      const line = buffer.slice(0, index).trim()
      cleanup()
      try {
        resolve(JSON.parse(line) as Record<string, unknown>)
      } catch {
        reject(new Error(`输入注入返回了无法解析的内容：${line.slice(0, 120)}`))
      }
    }
    const onExit = (): void => {
      cleanup()
      reject(new Error('输入注入进程已退出'))
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('输入注入超时'))
    }, 8_000)
    child.stdout.on('data', onData)
    child.once('exit', onExit)
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    } catch (error) {
      cleanup()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

function winRequest(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const next = winQueue.then(() => winSend(payload))
  winQueue = next.catch(() => undefined)
  return next
}

async function injectWindows(event: PluginInputEvent): Promise<{ ok: boolean }> {
  if (event.action === 'type') {
    return winChecked(await winRequest({ action: 'sendkeys', send: sendKeysText(event.text ?? '') }))
  }
  if (event.action === 'key') {
    return winChecked(await winRequest({ action: 'sendkeys', send: sendKeysFor(event.key ?? '') }))
  }
  if (event.action === 'move' || event.action === 'click') {
    const scale = screen.getPrimaryDisplay().scaleFactor || 1
    const x = Math.round((event.x ?? 0) * scale)
    const y = Math.round((event.y ?? 0) * scale)
    return winChecked(await winRequest({ action: event.action, x, y, button: event.button ?? 'left' }))
  }
  if (event.action === 'wheel') {
    const deltaX = clampWheelDelta(event.deltaX)
    const deltaY = clampWheelDelta(event.deltaY)
    if (deltaX === 0 && deltaY === 0) return { ok: true }
    const scale = screen.getPrimaryDisplay().scaleFactor || 1
    const x = Math.round((event.x ?? 0) * scale)
    const y = Math.round((event.y ?? 0) * scale)
    return winChecked(await winRequest({ action: 'wheel', x, y, deltaX, deltaY }))
  }
  throw new Error(`不支持的输入动作 ${String(event.action)}`)
}

/** 滚轮量：协议单位是像素（120 = 一格），限制在 ±1200 并取整。 */
export function clampWheelDelta(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(-1200, Math.min(1200, Math.round(value)))
}

function winChecked(answer: Record<string, unknown>): { ok: boolean } {
  if (answer['ok'] === true) return { ok: true }
  throw new Error(typeof answer['error'] === 'string' ? answer['error'] : '输入注入失败')
}

/** 把普通文本转成 SendKeys 语法（特殊字符要用 {} 包起来）。 */
export function sendKeysText(text: string): string {
  let out = ''
  for (const char of text) {
    if ('{}+^%~()'.includes(char)) out += `{${char}}`
    else if (char === '\n') out += '{ENTER}'
    else if (char === '\r') continue
    else if (char === '\t') out += '{TAB}'
    else out += char
  }
  return out
}

const SENDKEYS_NAMED: Record<string, string> = {
  enter: '{ENTER}',
  return: '{ENTER}',
  tab: '{TAB}',
  esc: '{ESC}',
  escape: '{ESC}',
  space: ' ',
  backspace: '{BACKSPACE}',
  delete: '{DELETE}',
  insert: '{INSERT}',
  home: '{HOME}',
  end: '{END}',
  pageup: '{PGUP}',
  pagedown: '{PGDN}',
  arrowup: '{UP}',
  arrowdown: '{DOWN}',
  arrowleft: '{LEFT}',
  arrowright: '{RIGHT}',
  up: '{UP}',
  down: '{DOWN}',
  left: '{LEFT}',
  right: '{RIGHT}',
}

/** `ctrl+c` / `Enter` / `a` → SendKeys 表达式。 */
export function sendKeysFor(key: string): string {
  const parts = key
    .split('+')
    .map((item) => item.trim())
    .filter(Boolean)
  const main = parts[parts.length - 1]
  if (!main) throw new Error('host.input key 需要 key')
  let prefix = ''
  for (const modifier of parts.slice(0, -1)) {
    const lower = modifier.toLowerCase()
    if (lower === 'ctrl' || lower === 'control') prefix += '^'
    else if (lower === 'alt' || lower === 'option') prefix += '%'
    else if (lower === 'shift') prefix += '+'
    else throw new Error(`不认识这个修饰键 ${modifier}`)
  }
  const lower = main.toLowerCase()
  const named = SENDKEYS_NAMED[lower]
  if (named) return prefix + named
  if (/^f([1-9]|1[0-2])$/.test(lower)) return `${prefix}{${lower.toUpperCase()}}`
  if (main.length === 1) return prefix + sendKeysText(main)
  throw new Error(`不认识这个按键 ${main}`)
}

// ---------------------------------------------------------------------------
// macOS：键盘与鼠标都走 JXA 的 CGEvent（只依赖「辅助功能」权限），计划由
// host-desktop-mac.ts 生成。每次调用起一个 osascript 进程（约 100ms）。
// ---------------------------------------------------------------------------

async function injectMac(event: PluginInputEvent): Promise<{ ok: boolean }> {
  const plan = planMacInput(event)
  // 画面是登录窗口会话代理给的：按键与鼠标也得从那个会话注入，用户会话的 CGEvent 进不了登录窗口。
  if (proxyFrameActive) {
    if (plan.kind === 'paste') {
      throw new Error('锁屏或登录窗口里输入不了中文等无法直接映射键码的文字：请只用英文、数字和符号，或到那台电脑前解锁')
    }
    try {
      await inputViaSessionProxy(plan as unknown as Record<string, unknown>)
      return { ok: true }
    } catch {
      // 代理刚退（比如正好解锁了，launchd 换回 Aqua 实例）：退回 JXA；锁屏状态别用缓存，现读一次。
      lockStateCache = null
    }
  }
  // 锁屏 / 停在登录窗口时，用户会话的 CGEvent 送不进 loginwindow：与其把点击丢进空处、
  // 控制端只看到「点了没反应」，不如把原因抛回去，由控制端显示在窗口里。
  if (await screenLockedCached()) {
    throw new Error(
      `被控电脑的${SCREEN_LOCKED_MARKER}，鼠标键盘进不去：请先在那台电脑上解锁（或在系统设置里关闭自动锁屏）；` +
        '要支持锁屏时远程操作，请在那台 mac 上打开「手机连接」→「本机权限与授权」，在「登录窗口会话代理」那一行点「安装会话代理」',
    )
  }
  if (!accessibilityTrusted()) {
    throw new Error(
      '被控 mac 还没给 Pilot 授予「辅助功能」权限，鼠标键盘会被系统丢弃：' +
        '请在那台 mac 打开「系统设置」→「隐私与安全性」→「辅助功能」，把 Pilot 打开',
    )
  }
  if (plan.kind === 'paste') return pasteViaClipboard(plan.text)
  const result = await runProcess('osascript', [
    '-l',
    'JavaScript',
    '-e',
    MAC_INPUT_SCRIPT,
    JSON.stringify(plan),
  ])
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'osascript 执行失败')
  return { ok: true }
}

/**
 * 映射不到键码的文字（中文等）：放进剪贴板、发 Cmd+V，再把原剪贴板内容写回。
 *
 * 剪贴板走 Electron 的 `clipboard`，不用 pbcopy/pbpaste：2026-12-18 在 mac-mini 上
 * 实测 pbcopy 写中文、pbpaste 读回成了乱码，Electron 的读写则正常。
 */
async function pasteViaClipboard(text: string): Promise<{ ok: boolean }> {
  const previous = String(await clipboard.readText())
  await clipboard.writeText(text)
  try {
    const paste = await runProcess('osascript', [
      '-l',
      'JavaScript',
      '-e',
      MAC_INPUT_SCRIPT,
      JSON.stringify({ kind: 'keys', steps: [{ code: 9, flags: MAC_FLAG_COMMAND }] }),
    ])
    if (paste.code !== 0) throw new Error(paste.stderr.trim() || 'osascript 执行失败')
    await sleep(200)
  } finally {
    await clipboard.writeText(previous)
  }
  return { ok: true }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function runProcess(
  command: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`${command} 执行超时`))
    }, 8_000)
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 0, stdout, stderr })
    })
  })
}

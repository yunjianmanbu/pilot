import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { desktopCapturer, type BrowserWindow, type NativeImage } from 'electron'
import { readWindowBounds, type WindowBounds } from './window-bounds'

/**
 * Screenshot capture for the agent. Privacy boundaries:
 * - default target is one window, never the whole desktop;
 * - a full-screen capture requires an explicit `target: "screen"` request;
 * - the model may name a window title, otherwise Pilot captures its own window.
 *
 * The image is compressed to a bounded JPEG data URL before it is attached to
 * the conversation. `screenshotFeedback` can turn attachment off entirely.
 */
export const MAX_SCREENSHOT_DATA_URL_CHARS = 110_000
const MAX_KEPT_FILES = 40
const DEFAULT_MAX_WIDTH = 1_440

export interface ScreenshotRequest {
  target?: 'window' | 'screen'
  windowTitle?: string
  /**
   * Exact `desktopCapturer` source id, e.g. "window:12345:0". Two windows can
   * share a title (two Pilot instances), so an id is the only unambiguous
   * selector. Get one from list_windows.
   */
  windowId?: string
  label?: string
  maxWidth?: number
}

export interface CapturableWindow {
  id: string
  title: string
  /**
   * 屏幕坐标系下的窗口矩形（物理像素，含 visible/minimized）。Windows 之外或
   * 读取失败时省略；它让模型能把截图里的像素换算成点击坐标，不必再手算。
   */
  bounds?: WindowBounds
}

/** List capturable windows with their stable desktopCapturer ids. */
export async function listCapturableWindows(root?: string): Promise<CapturableWindow[]> {
  const sources = await desktopCapturer.getSources({
    types: ['window'],
    thumbnailSize: { width: 0, height: 0 },
    fetchWindowIcons: false,
  })
  const windows: CapturableWindow[] = sources.map((source) => ({ id: source.id, title: source.name }))
  if (!root || windows.length === 0) return windows
  const bounds = await readWindowBounds(
    root,
    windows.map((window) => window.id),
  )
  if (bounds.size === 0) return windows
  return windows.map((window) => {
    const rect = bounds.get(window.id)
    return rect ? { ...window, bounds: rect } : window
  })
}

export interface ScreenshotCapture {
  dataUrl: string
  width: number
  height: number
  target: string
  path: string | null
  bytes: number
  /** 截图前的图像尺寸（缩略图原始像素）。 */
  sourceWidth: number
  sourceHeight: number
  /** 截图像素 -> 窗口像素的比例（windowBounds.width / width）；未知时为 1。 */
  scale: number
  /** 截图对应的窗口矩形（屏幕坐标，物理像素）；未知时省略。 */
  windowBounds?: WindowBounds
}

function safeLabel(value: string | undefined): string {
  const text = (value ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return text.slice(0, 48) || 'screenshot'
}

/**
 * Encode an image as JPEG, shrinking until the data URL fits the model's
 * per-image budget. Throws instead of sending an oversized payload.
 */
export function encodeJpegDataUrl(
  image: NativeImage,
  maxWidth = DEFAULT_MAX_WIDTH,
): {
  dataUrl: string
  width: number
  height: number
  bytes: number
  originalWidth: number
  originalHeight: number
} {
  const original = image.getSize()
  if (original.width < 1 || original.height < 1) throw new Error('Captured image is empty')
  const targetWidth = Math.min(maxWidth, original.width)
  const widths = [
    ...new Set(
      [targetWidth, 1_440, 1_200, 1_000, 800, 640, 480, 360, 280].filter(
        (width) => width <= targetWidth,
      ),
    ),
  ]
  for (const width of widths.length > 0 ? widths : [original.width]) {
    const scaled =
      original.width > width ? image.resize({ width, quality: 'good' }) : image
    for (const quality of [78, 62, 48, 36, 28]) {
      const jpeg = scaled.toJPEG(quality)
      const dataUrl = `data:image/jpeg;base64,${jpeg.toString('base64')}`
      if (dataUrl.length <= MAX_SCREENSHOT_DATA_URL_CHARS) {
        const size = scaled.getSize()
        return {
          dataUrl,
          width: size.width,
          height: size.height,
          bytes: jpeg.length,
          originalWidth: original.width,
          originalHeight: original.height,
        }
      }
    }
  }
  throw new Error(
    `Screenshot is too large to attach (limit ${MAX_SCREENSHOT_DATA_URL_CHARS} characters). Capture a smaller window or set screenshotFeedback off.`,
  )
}

async function pruneScreenshots(dir: string): Promise<void> {
  try {
    const names = (await readdir(dir)).filter((name) => /\.jpg$/i.test(name)).sort()
    const excess = names.length - MAX_KEPT_FILES
    for (const name of names.slice(0, Math.max(0, excess))) {
      await rm(join(dir, name), { force: true }).catch(() => undefined)
    }
  } catch {
    // Retention is best-effort; a failed prune must not fail the capture.
  }
}

async function saveImage(dir: string, name: string, bytes: Buffer): Promise<string | null> {
  try {
    await mkdir(dir, { recursive: true })
    await pruneScreenshots(dir)
    const path = join(dir, name)
    await writeFile(path, bytes)
    return path
  } catch {
    return null
  }
}

function toBuffer(dataUrl: string): Buffer {
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')
}

export async function captureScreenshot(input: {
  window: BrowserWindow | null
  saveDir: string
  request: ScreenshotRequest
  /** 工作区根目录；传入后才会读取窗口矩形（Windows 专用，失败即省略）。 */
  root?: string
}): Promise<ScreenshotCapture> {
  const { request } = input
  const target = request.target === 'screen' ? 'screen' : 'window'
  const maxWidth = Math.min(
    2_560,
    Math.max(480, Math.round(request.maxWidth ?? DEFAULT_MAX_WIDTH) || DEFAULT_MAX_WIDTH),
  )

  let image: NativeImage
  let targetLabel = target
  let capturedSourceId = ''
  const title = request.windowTitle?.trim() ?? ''
  const windowId = request.windowId?.trim() ?? ''

  if (target === 'window' && !title && !windowId) {
    if (!input.window || input.window.isDestroyed()) {
      throw new Error(
        'No window to capture. Pass windowId from list_windows, or windowTitle with the title of the app window you started.',
      )
    }
    image = await input.window.webContents.capturePage()
    targetLabel = 'pilot-window'
  } else {
    const types: Array<'window' | 'screen'> = [target]
    const sources = await desktopCapturer.getSources({
      types,
      thumbnailSize: { width: maxWidth, height: Math.round((maxWidth * 9) / 16) },
      fetchWindowIcons: false,
    })
    if (sources.length === 0) throw new Error(`No capturable ${target} found`)
    const source = windowId
      ? sources.find((entry) => entry.id === windowId)
      : title
        ? sources.find((entry) => entry.name.toLowerCase().includes(title.toLowerCase()))
        : sources[0]
    if (!source) {
      throw new Error(
        windowId
          ? `No ${target} with id "${windowId}". Available: ${sources
              .map((entry) => `${entry.id} | ${entry.name}`)
              .slice(0, 12)
              .join(' ; ')}`
          : `No ${target} whose title contains "${title}". Call list_windows for exact ids, or use this list: ${sources
              .map((entry) => `${entry.id} | ${entry.name}`)
              .slice(0, 12)
              .join(' ; ')}`,
      )
    }
    image = source.thumbnail
    capturedSourceId = source.id
    targetLabel = target === 'screen' ? 'screen' : `window:${source.name}`
  }

  const encoded = encodeJpegDataUrl(image, maxWidth)
  // 窗口矩形只在窗口截图上才有意义；屏幕截图没有可点击的窗口原点。
  const bounds =
    capturedSourceId && target === 'window' && input.root
      ? (await readWindowBounds(input.root, [capturedSourceId])).get(capturedSourceId)
      : undefined
  const scale =
    bounds && encoded.width > 0 ? Math.round((bounds.width / encoded.width) * 1_000) / 1_000 : 1
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const path = await saveImage(
    input.saveDir,
    `${stamp}-${safeLabel(request.label ?? title)}.jpg`,
    toBuffer(encoded.dataUrl),
  )
  return {
    dataUrl: encoded.dataUrl,
    width: encoded.width,
    height: encoded.height,
    target: targetLabel,
    path,
    bytes: encoded.bytes,
    sourceWidth: encoded.originalWidth,
    sourceHeight: encoded.originalHeight,
    scale,
    ...(bounds ? { windowBounds: bounds } : {}),
  }
}

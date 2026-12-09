import { app } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isDevChannel, type BuildChannel } from '../shared/build-channel'
import { processBuildChannel } from './build-info'

/**
 * The window icon and the tray icon both come from here.
 *
 * Windows reads a window's `WM_GETICON` for the taskbar, Alt-Tab and the
 * thumbnail preview, so a window created without an explicit icon has none and
 * the shell falls back to a class icon — a blank square under some themes.
 * Every window the app opens therefore passes this path.
 *
 * The file lives outside the asar on purpose: electron-builder copies it to
 * `resources/build` through `extraResources`, and a `<img>`-less shell API
 * cannot read an icon out of an asar archive.
 *
 * Two builds of this app can share one machine, so the dev build paints a
 * different icon: same glyph and same white P, the status dot in the
 * bottom-right corner is green instead of white (the product build uses a white
 * dot). `scripts/gen-brand-icons.mjs` writes those bytes as `icon-dev.ico` /
 * `icon-dev.png`; a dev build without them falls back to the product icon
 * instead of showing nothing.
 */
export interface IconLookupOptions {
  channel?: BuildChannel
  platform?: NodeJS.Platform
  /** Directories to search, in order. Defaults to `resources/build` + `build`. */
  roots?: string[]
  /** Injected for tests; defaults to `fs.existsSync`. */
  exists?: (path: string) => boolean
}

/**
 * File names to try for a channel, most specific first. Windows prefers `.ico`
 * (it carries the small sizes the shell uses for the taskbar), the others need
 * PNG.
 */
export function iconFileNames(platform: NodeJS.Platform, dev: boolean): string[] {
  const order = platform === 'win32' ? ['ico', 'png'] : ['png', 'ico']
  const base = order.map((ext) => `icon.${ext}`)
  const devNames = order.map((ext) => `icon-dev.${ext}`)
  return dev ? [...devNames, ...base] : base
}

export function appIconPath(options: IconLookupOptions = {}): string {
  const platform = options.platform ?? process.platform
  const channel = options.channel ?? processBuildChannel()
  const roots = options.roots ?? iconRoots()
  const exists = options.exists ?? ((file: string) => existsSync(file))
  for (const name of iconFileNames(platform, isDevChannel(channel))) {
    for (const root of roots) {
      const file = join(root, name)
      if (exists(file)) return file
    }
  }
  return ''
}

function iconRoots(): string[] {
  return app.isPackaged
    ? [join(process.resourcesPath, 'build'), join(__dirname, '../../build')]
    : [join(__dirname, '../../build')]
}

/** `BrowserWindow` options fragment that adds the icon when the file exists. */
export function windowIconOption(): { icon?: string } {
  const icon = appIconPath()
  return icon ? { icon } : {}
}

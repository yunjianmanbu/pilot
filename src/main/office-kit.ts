/**
 * Bundled LibreOffice: the Office layout engine that ships inside the app.
 *
 * The kit is DeepSeek's `@deepseek-ai/libreoffice-kit` — a headless LibreOffice
 * build plus a Node API that turns a Word / Excel / PowerPoint file into a PDF
 * without any office suite installed on the machine. It is the preview's first
 * choice because it behaves the same on every machine and never needs a local
 * WPS / Microsoft Office install; the locally installed suites only come into
 * play when the user explicitly opens the file with the native application.
 *
 * Two details matter for the packaged app:
 * - The kit is ESM, but the main bundle is CJS. It is loaded through a resolved
 *   absolute path with `require(esm)` instead of a bundle-time `import()`, so
 *   the dependency stays external and the engine is found at runtime.
 * - Native binaries (koffi, the engine executable) cannot run from inside
 *   `app.asar`, so the engine package is unpacked and the resolver rewrites the
 *   resolved manifest path to `app.asar.unpacked`.
 */
import { app } from 'electron'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Converter } from '@deepseek-ai/libreoffice-kit'
import { log } from './diagnostics'

/** One conversion may take this long before the engine is treated as hung. */
export const OFFICE_KIT_TIMEOUT_MS = 90_000

type KitModule = typeof import('@deepseek-ai/libreoffice-kit')

let kitEntry: string | null | undefined
let converter: Promise<Converter> | null = null

function appRequire(): NodeRequire {
  return createRequire(join(app.getAppPath(), 'package.json'))
}

/**
 * Resolved entry script of the kit, or null when it is not installed (a build
 * without the dependency, or a platform whose engine package is missing).
 */
function kitEntryPath(): string | null {
  if (kitEntry !== undefined) return kitEntry
  try {
    const manifest = appRequire().resolve('@deepseek-ai/libreoffice-kit/package.json')
    kitEntry = join(dirname(manifest), 'lib', 'index.js')
  } catch {
    kitEntry = null
  }
  return kitEntry
}

/** Cheap availability check — no engine process is started here. */
export function officeKitAvailable(): boolean {
  return kitEntryPath() !== null
}

function loadKit(): KitModule | null {
  const entry = kitEntryPath()
  if (!entry) return null
  try {
    // `require(esm)` works on the Node versions Electron ships; the kit has no
    // top-level await, so no ESM loader flag is needed.
    return appRequire()(entry) as KitModule
  } catch (error) {
    log({
      area: 'office-render',
      event: 'kit.load-failed',
      level: 'warn',
      detail: { note: String((error as Error)?.message ?? error).slice(0, 200) },
    })
    return null
  }
}

/**
 * Resolve an engine package the way the kit asks for it.
 *
 * Native files are unpacked beside the archive (`app.asar.unpacked`), so the
 * manifest the kit would find inside `app.asar` is rewritten to the unpacked
 * copy. In development there is no asar and the path is used as it is.
 */
function enginePackageResolver(entry: string): (name: string) => string {
  const kitRequire = createRequire(entry)
  return (name: string) => {
    const manifest = kitRequire.resolve(`${name}/package.json`)
    return manifest.replace(/\.asar(?=[\\/]|$)/, '.asar.unpacked')
  }
}

function getConverter(): Promise<Converter> {
  if (converter) return converter
  const entry = kitEntryPath()
  const kit = loadKit()
  if (!entry || !kit) return Promise.reject(new Error('office-kit-unavailable'))
  const created = kit
    .createConverter({
      timeoutMs: OFFICE_KIT_TIMEOUT_MS,
      resolveEnginePackage: enginePackageResolver(entry),
    })
    .catch((error) => {
      converter = null
      throw error
    })
  converter = created
  return created
}

/** Drop the shared converter so the next conversion starts a fresh engine. */
function dropConverter(): void {
  const current = converter
  converter = null
  if (current) void current.then((instance) => instance.dispose()).catch(() => undefined)
}

/**
 * Convert one document to PDF with the bundled LibreOffice.
 *
 * Returns the failure note instead of throwing, because the caller only decides
 * between the next engine and the built-in parser. The output path must not
 * exist: the kit refuses to overwrite.
 */
export async function convertWithOfficeKit(
  inputPath: string,
  outputPath: string,
): Promise<{ ok: boolean; note: string }> {
  let instance: Converter
  try {
    instance = await getConverter()
  } catch (error) {
    return { ok: false, note: `unavailable ${String((error as Error)?.message ?? error).slice(0, 120)}` }
  }
  try {
    await instance.render({ inputPath, outputPath })
    return { ok: true, note: '' }
  } catch (error) {
    // A failed conversion may leave the engine wedged; the next attempt starts
    // a fresh converter rather than reusing a process that already gave up.
    dropConverter()
    const code = (error as { code?: unknown })?.code
    const message = String((error as Error)?.message ?? error)
    return { ok: false, note: `${typeof code === 'string' ? `${code} ` : ''}${message}`.slice(0, 160) }
  }
}

/** Stop the engine process; used on quit and by tests. */
export async function disposeOfficeKit(): Promise<void> {
  const current = converter
  converter = null
  if (!current) return
  try {
    await (await current).dispose()
  } catch {
    // Already gone: nothing left to stop.
  }
}

// Keep the engine from outliving the app: an orphaned dsoffice.exe would keep
// a few hundred MB of memory busy until the next reboot.
app.once('before-quit', () => {
  void disposeOfficeKit()
})

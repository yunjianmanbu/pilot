/**
 * High-fidelity document preview: hand a Word / Excel / PowerPoint file to the
 * office suite installed on this machine and take back a PDF.
 *
 * Why not parse the file in the renderer: mammoth, read-excel-file and our own
 * pptx reader only recover *semantics*. Column widths, page breaks, headers and
 * footers, theme fonts, shapes and slide layout all disappear — and the whole
 * point of looking at a document inside Pilot is to decide how to change it, so
 * the layout itself is content. Rendering through the real office application
 * is the only way to see the same pages the user will see.
 *
 * Why a PDF and not HTML: the PDF is a closed page description. It cannot run
 * script, cannot reach the network and cannot reference anything outside the
 * machine, so the renderer keeps drawing it through the same jailed PDF.js path
 * it already uses for `.pdf` files.
 *
 * Engine order is bundled LibreOffice → LibreOffice installed on this machine.
 * The bundled engine (`office-kit.ts`) is preferred because it lays the file
 * out the same way on every machine and needs nothing installed. The locally
 * installed WPS / Microsoft Office are never driven from the preview: those
 * applications belong to the explicit "open with the system application"
 * action, where the user's own office suite opens the file natively (and a
 * COM call can neither pop a window into the preview nor fail silently on a
 * machine where the suite refuses automation).
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, open, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { access } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { app } from 'electron'
import type { DocumentRender, DocumentRenderEngine } from '../shared/types'
import { log } from './diagnostics'
import { convertWithOfficeKit, officeKitAvailable } from './office-kit'

/** Which office application family a document belongs to. */
export type OfficeFamily = 'word' | 'excel' | 'ppt'

/**
 * Extensions each application family can open. Legacy binary formats (`doc`,
 * `xls`, `ppt`) are here on purpose: they are exactly the ones the in-app
 * parsers cannot read and the office application can.
 */
const FAMILY_BY_EXTENSION: Record<string, OfficeFamily> = {
  doc: 'word',
  docx: 'word',
  docm: 'word',
  dot: 'word',
  dotx: 'word',
  dotm: 'word',
  rtf: 'word',
  odt: 'word',
  xls: 'excel',
  xlsx: 'excel',
  xlsm: 'excel',
  xlsb: 'excel',
  ods: 'excel',
  ppt: 'ppt',
  pptx: 'ppt',
  pptm: 'ppt',
  pps: 'ppt',
  ppsx: 'ppt',
  potx: 'ppt',
  potm: 'ppt',
  odp: 'ppt',
}

const PROBE_TTL_MS = 10 * 60 * 1000
/** One conversion is allowed this long before the engine is treated as hung. */
const CONVERT_TIMEOUT_MS = 90_000
/** Sources past this are not worth a 90s conversion; the renderer says so. */
const MAX_SOURCE_BYTES = 64 * 1024 * 1024
/** Cached PDFs kept on disk; older ones are pruned after each new render. */
const CACHE_KEEP_FILES = 80

/** Family for a file name, or null when this module cannot render it. */
export function officeFamilyOf(name: string): OfficeFamily | null {
  const matched = /\.([^./\\]+)$/.exec(String(name || '').trim())
  const extension = matched?.[1]?.toLowerCase() ?? ''
  return FAMILY_BY_EXTENSION[extension] ?? null
}

/**
 * True when the host can drive any office application at all.
 *
 * `pilot serve` runs on plain Node and could convert, but the PDF bytes would
 * have to travel to the browser as one WebSocket frame; the browser side then
 * falls back to its own parsers, which is what it does today for every file.
 */
export function officeRenderSupported(): boolean {
  return typeof process.versions.electron === 'string'
}

/* ── engine discovery ───────────────────────────────────────────────────── */

const SOFFICE_CANDIDATES: Record<string, string[]> = {
  win32: [
    'C:/Program Files/LibreOffice/program/soffice.exe',
    'C:/Program Files (x86)/LibreOffice/program/soffice.exe',
  ],
  darwin: ['/Applications/LibreOffice.app/Contents/MacOS/soffice'],
  linux: [
    '/usr/bin/soffice',
    '/usr/bin/libreoffice',
    '/usr/lib/libreoffice/program/soffice',
    '/snap/bin/libreoffice',
  ],
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function findSoffice(): Promise<string | null> {
  const candidates = SOFFICE_CANDIDATES[process.platform] ?? []
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate
  }
  return null
}

interface ProbeState {
  at: number
  engines: DocumentRenderEngine[]
  soffice: string | null
}

let probe: ProbeState | null = null

/**
 * Which LibreOffice flavours this build can drive: the bundled engine first,
 * then an installed LibreOffice as the fallback. Installed WPS / Microsoft
 * Office are deliberately absent — the preview never drives them.
 */
async function detectEngines(): Promise<ProbeState> {
  if (probe && Date.now() - probe.at < PROBE_TTL_MS) return probe
  const engines: DocumentRenderEngine[] = []
  if (officeKitAvailable()) engines.push('libreoffice-kit')
  const soffice = await findSoffice()
  if (soffice) engines.push('libreoffice')
  probe = { at: Date.now(), engines, soffice }
  return probe
}

/** The bundled engine always comes first; the installed one is the fallback. */
function orderedEngines(available: DocumentRenderEngine[]): DocumentRenderEngine[] {
  if (!available.includes('libreoffice-kit')) return available
  return ['libreoffice-kit', ...available.filter((engine) => engine !== 'libreoffice-kit')]
}

/* ── process helpers ───────────────────────────────────────────────────── */

interface ProcessOutcome {
  code: number
  output: string
  timedOut: boolean
}

function runProcess(command: string, args: string[], timeoutMs: number): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const timedOut = Boolean((error as { killed?: boolean } | null)?.killed)
        const code = error ? Number((error as { code?: unknown }).code ?? 1) || 1 : 0
        resolve({ code, output: `${stdout ?? ''}\n${stderr ?? ''}`, timedOut })
      },
    )
  })
}


/* ── conversion ────────────────────────────────────────────────────────── */

async function convertWithEngine(
  engine: DocumentRenderEngine,
  family: OfficeFamily,
  source: string,
  out: string,
  soffice: string | null,
): Promise<boolean> {
  if (engine === 'libreoffice-kit') {
    const started = Date.now()
    // The kit refuses an existing output path: a leftover from an interrupted
    // run is cleared first so it cannot be mistaken for a fresh result.
    await unlink(out).catch(() => undefined)
    const result = await convertWithOfficeKit(source, out)
    const ok = result.ok && (await isUsablePdf(out))
    logConversion(engine, family, ok, Date.now() - started, ok ? '' : result.note)
    return ok
  }
  // The installed LibreOffice works on a copy inside the cache directory: it
  // drops `~$` lock files next to the original, and a read-only workspace file
  // must not make the preview fail for a reason the user cannot see.
  const dir = dirnameOf(out)
  const work = join(dir, `in-${basename(out, '.pdf')}${extname(source)}`)
  try {
    await copyFile(source, work)
  } catch {
    return false
  }
  try {
    if (!soffice) return false
    const started = Date.now()
    const result = await runProcess(
      soffice,
      [
        '--headless',
        '--norestore',
        '--nolockcheck',
        `-env:UserInstallation=${pathToFileUrl(join(dir, 'lo-profile'))}`,
        '--convert-to',
        'pdf',
        '--outdir',
        dir,
        work,
      ],
      CONVERT_TIMEOUT_MS,
    )
    // LibreOffice names the output after the input, so it lands beside `work`.
    const produced = join(dir, `${basename(work, extname(work))}.pdf`)
    const ok = await moveInto(produced, out)
    logConversion(engine, family, ok, Date.now() - started, ok ? '' : firstLine(result.output))
    return ok
  } finally {
    await unlink(work).catch(() => undefined)
  }
}

function dirnameOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index > 0 ? path.slice(0, index) : '.'
}

function pathToFileUrl(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  return `file:///${normalized.replace(/^\/+/, '')}`
}

async function moveInto(from: string, to: string): Promise<boolean> {
  if (!(await isUsablePdf(from))) return false
  try {
    const bytes = await readFile(from)
    await writeFile(to, bytes)
    await unlink(from).catch(() => undefined)
    return true
  } catch {
    return false
  }
}

/** A real PDF starts with `%PDF-`; an empty or HTML error page does not. */
async function isUsablePdf(path: string): Promise<boolean> {
  // An office application can still hold the handle right after it reports
  // success, so a locked file is retried instead of being read as a failure.
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const info = await stat(path)
      if (!info.isFile() || info.size < 1024) return false
      const handle = await open(path, 'r')
      try {
        const head = Buffer.alloc(5)
        await handle.read(head, 0, 5, 0)
        if (head.toString('latin1') === '%PDF-') return true
      } finally {
        await handle.close()
      }
      return false
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') return false
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return false
}

function firstLine(output: string): string {
  const line = output
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0)
  if (!line) return ''
  return line.length > 120 ? `${line.slice(0, 117)}…` : line
}

function logConversion(
  engine: DocumentRenderEngine,
  family: OfficeFamily,
  ok: boolean,
  ms: number,
  note: string,
): void {
  log({
    area: 'office-render',
    event: 'convert',
    level: ok ? 'info' : 'warn',
    detail: { engine, family, ok, ms, note },
  })
}

/* ── cache ─────────────────────────────────────────────────────────────── */

async function cacheDirectory(): Promise<string> {
  const dir = join(app.getPath('userData'), 'office-pdf-cache')
  await mkdir(dir, { recursive: true })
  return dir
}

function cacheKey(source: string, size: number, mtimeMs: number, engine: string): string {
  return createHash('sha1')
    .update(`${source}|${size}|${Math.round(mtimeMs)}|${engine}|v1`)
    .digest('hex')
    .slice(0, 32)
}

async function pruneCache(dir: string): Promise<void> {
  try {
    const names = await readdir(dir)
    const files: { path: string; at: number }[] = []
    for (const name of names) {
      const path = join(dir, name)
      const info = await stat(path).catch(() => null)
      if (info?.isFile()) files.push({ path, at: info.mtimeMs })
    }
    if (files.length <= CACHE_KEEP_FILES) return
    files.sort((left, right) => left.at - right.at)
    for (const entry of files.slice(0, files.length - CACHE_KEEP_FILES)) {
      await unlink(entry.path).catch(() => undefined)
    }
  } catch {
    // Maintenance only: a locked file just stays for the next round.
  }
}

/* ── public entry ──────────────────────────────────────────────────────── */

/** In-flight conversions, so a double-click does not start two office apps. */
const inflight = new Map<string, Promise<Uint8Array | null>>()
/** Conversions are serialised: two COM instances of one suite fight over focus. */
let queue: Promise<unknown> = Promise.resolve()

function serialize<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task)
  queue = next.catch(() => undefined)
  return next
}

/**
 * Render one document to PDF bytes.
 *
 * The caller passes an absolute path already resolved inside the open
 * workspace; this module never looks at a path the jail has not approved.
 */
export async function renderDocumentPdf(absolutePath: string): Promise<DocumentRender> {
  if (!officeRenderSupported()) return { engine: null, reason: 'server' }
  const family = officeFamilyOf(absolutePath)
  if (!family) return { engine: null, reason: 'unsupported' }
  const info = await stat(absolutePath).catch(() => null)
  if (!info?.isFile()) return { engine: null, reason: 'missing' }
  if (info.size > MAX_SOURCE_BYTES) return { engine: null, reason: 'large' }

  const discovered = await detectEngines()
  const engines = orderedEngines(discovered.engines)
  if (engines.length === 0) return { engine: null, reason: 'no-engine' }
  const dir = await cacheDirectory()

  for (const engine of engines) {
    const key = cacheKey(absolutePath, info.size, info.mtimeMs, engine)
    const out = join(dir, `${key}.pdf`)
    if (await isUsablePdf(out)) {
      const bytes = await readFile(out).catch(() => null)
      if (bytes) {
        return { engine, pdf: new Uint8Array(bytes), cached: true }
      }
    }
    if (!inflight.has(key)) {
      inflight.set(
        key,
        serialize(async () => {
          const ok = await convertWithEngine(engine, family, absolutePath, out, discovered.soffice)
          if (!ok) return null
          void pruneCache(dir)
          return readFile(out).then(
            (bytes) => new Uint8Array(bytes),
            () => null,
          )
        }).finally(() => inflight.delete(key)),
      )
    }
    const produced = await inflight.get(key)
    if (produced) {
      return { engine, pdf: produced, cached: false }
    }
  }

  return { engine: null, reason: 'failed' }
}

/** Test seam: forget the probe so a changed machine is re-read. */
export function resetOfficeRenderState(): void {
  probe = null
}

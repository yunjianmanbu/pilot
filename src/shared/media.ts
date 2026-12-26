/**
 * Pure helpers behind the in-app resource preview: what a file is, how it is
 * served over HTTP, how relative references resolve, and how the preview zooms.
 *
 * Kept free of Electron imports (and of `Buffer`) so the unit tests run them in
 * plain Node and the renderer can build the same URLs the main process serves.
 */

/** Custom scheme that streams workspace files into the renderer. */
export const MEDIA_SCHEME = 'pilot-media'

/** Host part of every generated URL; the jail check happens on the main side. */
const MEDIA_HOST = 'local'

/** Second path segment marking "serve this folder's subtree" instead of one file. */
const DIR_SEGMENT = 'd'

/**
 * Leading path segment carrying the workspace a URL belongs to.
 *
 * Media used to be served only from the *active* workspace, which broke every
 * preview of a file that lives elsewhere — a favourite from another project, a
 * document window opened from the favourites list. The URL now names its own
 * root (`w/<base64url(absolute root)>/…`); the main process still decides
 * whether that root may be read, so this is a routing hint, not a permission.
 */
const WORKSPACE_SEGMENT = 'w'

/**
 * HTTP prefix used when no custom scheme exists (`pilot serve` in a browser).
 *
 * A browser tab cannot register `pilot-media:`, so the headless host serves the
 * same URLs under `/media/`. The renderer sets this once from its entry point;
 * the desktop window leaves it empty and keeps the protocol handler.
 */
export const MEDIA_HTTP_PREFIX = '/media'

let mediaOrigin: string | null = null

/** Switch URL generation between `pilot-media:` and an HTTP prefix. */
export function setMediaOrigin(prefix: string | null): void {
  const value = (prefix ?? '').trim()
  mediaOrigin = value ? value.replace(/\/+$/, '') : null
}

/** The `/media`-style prefix in use, or null for the `pilot-media:` scheme. */
export function currentMediaOrigin(): string | null {
  return mediaOrigin
}

/**
 * Turn a served `/media/...` path back into the `pilot-media:` URL the shared
 * parser already understands, so the jail check stays in one place.
 */
export function mediaUrlFromHttpPath(pathname: string): string | null {
  if (!pathname.startsWith(`${MEDIA_HTTP_PREFIX}/`)) return null
  const rest = pathname.slice(MEDIA_HTTP_PREFIX.length + 1)
  return rest ? `${MEDIA_SCHEME}://${MEDIA_HOST}/${rest}` : null
}

/**
 * `text` and `markdown` are read into memory and rendered by React; every other
 * kind is streamed by the protocol handler.
 *
 * `pdf`, `docx`, `xlsx` and `pptx` are parsed in the renderer after being
 * streamed: the bytes are fetched from the same workspace-jailed URL, so a
 * document outside the open workspace still cannot be reached. `document` is
 * every other office/e-book format we recognise but cannot render in-app —
 * those get an explanation and a "open with the system app" button instead of
 * being misread as UTF-8 text.
 */
export type PreviewKind =
  | 'text'
  | 'markdown'
  | 'image'
  | 'video'
  | 'audio'
  | 'html'
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'document'

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'avif',
  'svg',
])

const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'ogv', 'mov', 'm4v', 'mkv'])

const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac'])

const HTML_EXTENSIONS = new Set(['html', 'htm'])

const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown', 'mdx'])

const PDF_EXTENSIONS = new Set(['pdf'])

const DOCX_EXTENSIONS = new Set(['docx', 'docm', 'dotx', 'dotm'])

const XLSX_EXTENSIONS = new Set(['xlsx', 'xlsm'])

const PPTX_EXTENSIONS = new Set(['pptx', 'pptm', 'ppsx', 'potx', 'potm'])

/**
 * Office and e-book formats we recognise but do not render in-app.
 *
 * The legacy binary Office formats (`doc`, `xls`, `ppt`) share the extension of
 * nothing else, so misreading them as UTF-8 used to produce a screen of
 * mojibake instead of an honest "cannot preview this here". The list matches
 * `DOCUMENT_TYPES` in `pilot-link/lib/files.js`, so the phone and the desktop
 * agree on what counts as a document.
 */
const OFFICE_EXTENSIONS = new Set([
  'doc',
  'dot',
  'xls',
  'xlsb',
  'ppt',
  'pps',
  'pot',
  'rtf',
  'odt',
  'ods',
  'odp',
  'pages',
  'numbers',
  'key',
])

/**
 * Legacy Office formats the office engine lays out as PDF before anything can
 * be shown or read: they are binary containers, not OOXML zips, so neither the
 * renderer nor `read_file` can open them on their own. The families match
 * `FAMILY_BY_EXTENSION` in `src/main/office-render.ts`.
 */
const LEGACY_WORD_EXTENSIONS = new Set(['doc', 'dot', 'rtf', 'odt'])
const LEGACY_EXCEL_EXTENSIONS = new Set(['xls', 'xlsb', 'ods'])
const LEGACY_SLIDES_EXTENSIONS = new Set(['ppt', 'pps', 'odp'])

const CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pptm: 'application/vnd.ms-powerpoint.presentation.macroEnabled.12',
}

function extensionOf(name: string): string {
  const matched = /\.([^./\\]+)$/.exec(String(name || '').trim())
  return matched?.[1] ? matched[1].toLowerCase() : ''
}

/** How the renderer should present a file, by extension. */
export function previewKindOf(name: string): PreviewKind {
  const ext = extensionOf(name)
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (VIDEO_EXTENSIONS.has(ext)) return 'video'
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio'
  if (HTML_EXTENSIONS.has(ext)) return 'html'
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown'
  if (PDF_EXTENSIONS.has(ext)) return 'pdf'
  if (DOCX_EXTENSIONS.has(ext)) return 'docx'
  if (XLSX_EXTENSIONS.has(ext)) return 'xlsx'
  if (PPTX_EXTENSIONS.has(ext)) return 'pptx'
  if (OFFICE_EXTENSIONS.has(ext)) return 'document'
  return 'text'
}

/** True when the main process has to read the file into memory as UTF-8. */
export function isTextKind(kind: PreviewKind): boolean {
  return kind === 'text' || kind === 'markdown'
}

/** True for the document kinds the renderer parses itself. */
export function isParsedDocumentKind(kind: PreviewKind): boolean {
  return kind === 'pdf' || kind === 'docx' || kind === 'xlsx' || kind === 'pptx'
}

/** True for every kind that is shown as a document rather than as text. */
export function isDocumentKind(kind: PreviewKind): boolean {
  return isParsedDocumentKind(kind) || kind === 'document'
}

/** True when the file can be shown by an <img>, <video> or <audio> tag. */
export function isMediaKind(kind: PreviewKind): boolean {
  return kind === 'image' || kind === 'video' || kind === 'audio'
}

export type LegacyOfficeFamily = 'word' | 'excel' | 'ppt'

/**
 * Which office family a legacy document belongs to; null for everything else.
 * Used on both sides: the preview asks the office engine to lay it out, and
 * `read_file` asks the same engine for a PDF whose text layer it can extract.
 */
export function legacyOfficeFamilyOf(name: string): LegacyOfficeFamily | null {
  const ext = extensionOf(name)
  if (LEGACY_WORD_EXTENSIONS.has(ext)) return 'word'
  if (LEGACY_EXCEL_EXTENSIONS.has(ext)) return 'excel'
  if (LEGACY_SLIDES_EXTENSIONS.has(ext)) return 'ppt'
  return null
}

export function contentTypeFor(name: string): string {
  return CONTENT_TYPES[extensionOf(name)] ?? 'application/octet-stream'
}

/* ── media URLs ─────────────────────────────────────────────────────────── */

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

function base64Char(value: number): string {
  return BASE64URL.charAt(value & 63)
}

/** base64url of the UTF-8 bytes, no padding — identical to Node's `base64url`. */
export function encodeMediaPath(relativePath: string): string {
  const bytes = new TextEncoder().encode(relativePath)
  let out = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0
    const second = bytes[index + 1]
    const third = bytes[index + 2]
    out += base64Char(first >> 2)
    out += base64Char(((first & 0b11) << 4) | ((second ?? 0) >> 4))
    if (second === undefined) break
    out += base64Char(((second & 0b1111) << 2) | ((third ?? 0) >> 6))
    if (third === undefined) break
    out += base64Char(third)
  }
  return out
}

/** Inverse of {@link encodeMediaPath}; null for anything that is not base64url. */
export function decodeMediaPath(encoded: string): string | null {
  const text = String(encoded ?? '')
  if (!text) return null
  const bytes: number[] = []
  let buffer = 0
  let bits = 0
  for (const char of text) {
    const value = BASE64URL.indexOf(char)
    if (value < 0) return null
    buffer = (buffer << 6) | value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes.push((buffer >> bits) & 0xff)
    }
  }
  try {
    return new TextDecoder().decode(new Uint8Array(bytes)) || null
  } catch {
    return null
  }
}

/** `docs/a.md` → `docs`; `a.md` → ``. */
export function dirOf(filePath: string): string {
  const parts = posixSegments(filePath)
  parts.pop()
  return parts.join('/')
}

function posixSegments(value: string): string[] {
  return String(value ?? '')
    .split('/')
    .filter((part) => part.length > 0 && part !== '.')
}

function mediaOriginFor(): string {
  return mediaOrigin ? `${mediaOrigin}/` : `${MEDIA_SCHEME}://${MEDIA_HOST}/`
}

/** `w/<base64url(root)>/` for an explicit root; empty when the active one applies. */
function scopePath(workspace?: string | null): string {
  const value = String(workspace ?? '').trim()
  return value ? `${WORKSPACE_SEGMENT}/${encodeMediaPath(value)}/` : ''
}

/**
 * `pilot-media://local/<base64url(workspace-relative path)>` — absolute paths
 * are refused, because the main process decodes this with the workspace jail.
 *
 * Pass `workspace` (an absolute root the main process already knows) when the
 * file may live outside the active workspace; the folder, file and reference
 * builders all keep that scope in the URL.
 */
export function mediaUrlFor(relativePath: string, workspace?: string | null): string {
  return `${mediaOriginFor()}${scopePath(workspace)}${encodeMediaPath(relativePath)}`
}

/**
 * Base URL of a folder, with the trailing slash kept so that a relative
 * reference inside a served document is appended instead of replacing the last
 * segment. The empty (workspace root) folder is encoded as `.`.
 */
export function mediaDirUrlFor(dir: string, workspace?: string | null): string {
  const normalized = posixSegments(dir).join('/')
  return `${mediaOriginFor()}${scopePath(workspace)}${DIR_SEGMENT}/${encodeMediaPath(
    normalized || '.',
  )}/`
}

/**
 * The same file as {@link mediaUrlFor}, but addressed *inside* its folder. A
 * local HTML page loaded from here resolves `img/logo.png` (and its own CSS/JS)
 * against the folder instead of a flat encoded blob.
 */
export function mediaFileUrlFor(relativePath: string, workspace?: string | null): string {
  const segments = posixSegments(relativePath)
  const name = segments.pop() ?? ''
  if (!name) return mediaUrlFor(relativePath, workspace)
  return `${mediaDirUrlFor(segments.join('/'), workspace)}${encodeURIComponent(name)}`
}

export interface MediaUrlTarget {
  /** Folder the request is rooted at; empty for a single-file URL. */
  base: string
  /** Path below {@link base}: the file itself, or anything relative to it. */
  tail: string
  /**
   * Absolute root the URL names, present only for scoped URLs. The main process
   * verifies it before serving; `undefined` means "the active workspace".
   */
  workspace?: string
}

function decodeSegment(value: string): string | null {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

/** Split a `pilot-media:` URL into its folder root and the path below it. */
export function parseMediaUrl(raw: unknown): MediaUrlTarget | null {
  if (typeof raw !== 'string') return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== `${MEDIA_SCHEME}:`) return null
  // Only the host we generate is served; a foreign one is a malformed URL, not
  // a second route into the disk.
  if (parsed.host && parsed.host !== MEDIA_HOST) return null
  let segments = parsed.pathname.split('/').filter((part) => part.length > 0)
  let workspace: string | undefined
  if (segments[0] === WORKSPACE_SEGMENT) {
    const encoded = decodeSegment(segments[1] ?? '')
    const root = encoded === null ? null : decodeMediaPath(encoded)
    if (!root) return null
    workspace = root
    segments = segments.slice(2)
  }
  const scope = workspace === undefined ? {} : { workspace }
  if (segments[0] === DIR_SEGMENT) {
    const encoded = decodeSegment(segments[1] ?? '')
    const base = encoded === null ? null : decodeMediaPath(encoded)
    if (base === null) return null
    const rest: string[] = []
    for (const raw of segments.slice(2)) {
      const decoded = decodeSegment(raw)
      if (decoded === null) return null
      rest.push(decoded)
    }
    return { base: base === '.' ? '' : base, tail: rest.join('/'), ...scope }
  }
  const decoded = segments[0] ? decodeMediaPath(decodeSegment(segments[0]) ?? '') : null
  return decoded ? { base: '', tail: decoded, ...scope } : null
}

/**
 * Join a folder root and a relative tail into one workspace-relative path.
 * `..` is refused outright: a served page must not climb out of its folder.
 */
export function joinMediaPath(base: string, tail: string): string | null {
  const parts: string[] = []
  for (const raw of `${base}/${tail}`.split('/')) {
    const part = raw.trim()
    if (!part || part === '.') continue
    if (part === '..') return null
    parts.push(part)
  }
  return parts.length > 0 ? parts.join('/') : null
}

/** Workspace-relative path behind a `pilot-media:` URL, or null when malformed. */
export function mediaPathFromUrl(raw: unknown): string | null {
  const target = parseMediaUrl(raw)
  return target ? joinMediaPath(target.base, target.tail) : null
}

/**
 * Resolve a reference found inside `baseDir` (a markdown image, an HTML asset)
 * to a `pilot-media:` URL. Absolute, external and `..` references are refused,
 * so a document cannot point the renderer at anything outside the workspace.
 */
export function resolveMediaRef(
  baseDir: string,
  ref: unknown,
  workspace?: string | null,
): string | null {
  if (typeof ref !== 'string') return null
  const text = ref.trim()
  if (!text) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    return text.toLowerCase().startsWith(`${MEDIA_SCHEME}:`) ? text : null
  }
  if (text.startsWith('#') || text.startsWith('//')) return null
  const clean = text.split('#')[0]?.split('?')[0] ?? ''
  if (!clean) return null
  const decoded = decodeSegment(clean)
  if (decoded === null) return null
  // A leading slash means "from the workspace root", the same as a web server.
  const joined = joinMediaPath(decoded.startsWith('/') ? '' : baseDir, decoded)
  return joined ? mediaUrlFor(joined, workspace) : null
}

/* ── zoom ───────────────────────────────────────────────────────────────── */

/** Discrete zoom levels: enough range to read a diagram, never a lost state. */
export const ZOOM_STEPS = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3] as const

export const ZOOM_MIN: number = ZOOM_STEPS[0]
export const ZOOM_MAX: number = ZOOM_STEPS[ZOOM_STEPS.length - 1] ?? 3

/** Keep a zoom factor inside the supported range; junk becomes 100%. */
export function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value))
}

function nearestZoomIndex(zoom: number): number {
  const target = clampZoom(zoom)
  let best = 0
  let bestDelta = Number.POSITIVE_INFINITY
  ZOOM_STEPS.forEach((step, index) => {
    const delta = Math.abs(step - target)
    if (delta < bestDelta) {
      bestDelta = delta
      best = index
    }
  })
  return best
}

/** Next preset level in `direction`; stops at the ends instead of wrapping. */
export function stepZoom(current: number, direction: 1 | -1): number {
  const index = nearestZoomIndex(current)
  const next = ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, index + direction))]
  return next ?? 1
}

export function zoomLabel(zoom: number): string {
  return `${Math.round(clampZoom(zoom) * 100)}%`
}

/**
 * Zoom intent of a key press: `1` in, `-1` out, `0` reset, `null` not a zoom
 * key. Callers pass `ctrlKey || metaKey` because both bind the same way.
 */
export function zoomShortcut(key: string, modifier: boolean): 1 | -1 | 0 | null {
  if (!modifier) return null
  if (key === '=' || key === '+' || key === 'Add') return 1
  if (key === '-' || key === '_' || key === 'Subtract') return -1
  if (key === '0') return 0
  return null
}

export interface ByteRange {
  start: number
  end: number
}

/**
 * Parse a single-range `Range` header. Video and audio seeking needs 206
 * responses, so the protocol handler answers them instead of buffering the
 * whole file.
 */
export function parseByteRange(header: string | null | undefined, size: number): ByteRange | null {
  if (!header || !Number.isFinite(size) || size <= 0) return null
  const matched = /^bytes=(\d*)-(\d*)$/i.exec(String(header).trim())
  if (!matched) return null
  const [, rawStart, rawEnd] = matched
  if (!rawStart && !rawEnd) return null

  if (!rawStart) {
    // `bytes=-500` asks for the last 500 bytes.
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    const start = Math.max(0, size - suffix)
    return { start, end: size - 1 }
  }

  const start = Number(rawStart)
  if (!Number.isFinite(start) || start >= size) return null
  const end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1
  if (!Number.isFinite(end) || end < start) return null
  return { start, end }
}

export type OpenLinkKind = 'preview' | 'external' | 'media'

export interface OpenLinkTarget {
  kind: OpenLinkKind
  url: string
}

/**
 * Decide what a clicked or pasted link means. Only web links get an in-app
 * preview window, `mailto:` goes straight to the OS, and `pilot-media:` is
 * answered by the preview window after the workspace jail check. Anything
 * else (file:, javascript:, custom app schemes) is refused.
 */
export function parseOpenLink(raw: unknown): OpenLinkTarget | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text || text.length > 2048) return null
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    return null
  }
  const scheme = parsed.protocol.toLowerCase()
  if (scheme === 'http:' || scheme === 'https:') return { kind: 'preview', url: parsed.toString() }
  if (scheme === 'mailto:' || scheme === 'tel:') return { kind: 'external', url: parsed.toString() }
  if (scheme === `${MEDIA_SCHEME}:`) return { kind: 'media', url: parsed.toString() }
  return null
}

/** Host shown on a link chip; keeps very long paths out of the UI. */
export function linkLabel(raw: string): string {
  try {
    const parsed = new URL(String(raw).trim())
    const rest = `${parsed.pathname}${parsed.search}`.replace(/\/$/, '')
    const label = `${parsed.host}${rest === '/' ? '' : rest}`
    return label.length > 64 ? `${label.slice(0, 61)}…` : label
  } catch {
    const text = String(raw)
    return text.length > 64 ? `${text.slice(0, 61)}…` : text
  }
}

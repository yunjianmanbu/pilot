/**
 * `.pptx` → an outline the preview can draw.
 *
 * There is no in-app layout engine for Office shapes, so this reads the deck
 * as a ZIP (`pptx` is OPC/XML) and reports, per slide, the paragraphs in
 * reading order plus the pictures it references. That is an honest outline: a
 * reader sees the words and the images on every page, but not the exact
 * positions. Parsing is pure — no DOM, no React — so the unit tests can run it
 * against a ZIP built on the fly.
 */

import JSZip from 'jszip'
import {
  decodeXmlText,
  notesParagraphs,
  parseRelationships,
  relsPathOf,
  resolvePartPath,
  slideOrder,
  slideParagraphs,
} from '../../../shared/pptx-xml'
import { parsePptxTheme, parseSlideLayout, type PptxShape } from './pptx-layout'

// 解析原语住在 shared 里（主进程的 read_file 用同一套），这里继续导出，
// 既有调用方与测试的 import 路径不变。
export { decodeXmlText, notesParagraphs, parseRelationships, slideParagraphs }

/** One picture of a slide, already inlined as a `data:` URL. */
export interface PptxImage {
  src: string
  /** `wdith`/`height` come from the file name suffix when PowerPoint wrote one. */
  name: string
}

export interface PptxSlide {
  /** 1-based page number shown in the header. */
  number: number
  /** 按阅读顺序取出的段落：版式画不出来时的大纲，也是给模型读的纯文字。 */
  paragraphs: string[]
  images: PptxImage[]
  /** Notes text when the deck carries speaker notes. */
  notes: string[]
  /** 版式近似：每个形状的位置、字号、颜色。这一页没有可定位的形状时为空。 */
  shapes: PptxShape[]
  /** 幻灯片底色 `#RRGGBB`（`p:bg` 的纯色填充）。 */
  background?: string
}

export interface PptxDeck {
  slides: PptxSlide[]
  /** Slide size in EMU, used to keep the page aspect ratio. */
  width: number
  height: number
  /** True when the deck has more slides than the preview draws. */
  truncated: boolean
}

/** A deck this large is a brochure, not something a drawer previews. */
const MAX_SLIDES = 200
/** Total bytes of inlined pictures; past this the rest are skipped by name. */
const MAX_INLINE_BYTES = 24 * 1024 * 1024

const EMU_PER_INCH = 914_400
const DEFAULT_WIDTH = 12_192_000
const DEFAULT_HEIGHT = 6_858_000

function slideSize(presentationXml: string): { width: number; height: number } {
  const matched = /<p:sldSz\b([^>]*)\/?>/.exec(String(presentationXml ?? ''))
  const attrs = matched?.[1] ?? ''
  const width = Number(/\bcx="(\d+)"/.exec(attrs)?.[1])
  const height = Number(/\bcy="(\d+)"/.exec(attrs)?.[1])
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT }
  }
  return { width, height }
}

function mimeForPart(name: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ''
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'gif') return 'image/gif'
  if (ext === 'svg') return 'image/svg+xml'
  if (ext === 'bmp') return 'image/bmp'
  if (ext === 'tif' || ext === 'tiff') return 'image/tiff'
  if (ext === 'emf' || ext === 'wmf') return 'image/emf'
  return 'image/png'
}

/**
 * Read a deck. `data` is the raw `.pptx` bytes.
 *
 * A slide whose XML cannot be read is kept as an empty page instead of failing
 * the whole preview: one broken page must not hide the other forty.
 */
export async function parsePptx(data: ArrayBuffer): Promise<PptxDeck> {
  const zip = await JSZip.loadAsync(data)
  const readText = async (path: string): Promise<string> => {
    const entry = zip.file(path)
    return entry ? entry.async('string') : ''
  }

  const presentationXml = await readText('ppt/presentation.xml')
  const presentationRels = parseRelationships(await readText('ppt/_rels/presentation.xml.rels'))
  let order = slideOrder(presentationXml, presentationRels)
  if (order.length === 0) {
    // A deck without `sldIdLst` is malformed; fall back to the file names so
    // the pages still show up in numeric order.
    order = Object.keys(zip.files)
      .filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path))
      .sort((left, right) => {
        const a = Number(/slide(\d+)\.xml$/.exec(left)?.[1] ?? 0)
        const b = Number(/slide(\d+)\.xml$/.exec(right)?.[1] ?? 0)
        return a - b
      })
  }

  const { width, height } = slideSize(presentationXml)
  const slides: PptxSlide[] = []
  let inlined = 0

  // 主题与母版给出默认颜色、字号；同一个部件被多页共用，读一次缓存。
  const partCache = new Map<string, string>()
  const readCached = async (path: string): Promise<string> => {
    if (!path) return ''
    const cached = partCache.get(path)
    if (cached !== undefined) return cached
    const text = await readText(path)
    partCache.set(path, text)
    return text
  }
  const theme = parsePptxTheme(
    await readCached('ppt/theme/theme1.xml'),
    await readCached('ppt/slideMasters/slideMaster1.xml'),
  )

  for (const part of order.slice(0, MAX_SLIDES)) {
    const xml = await readText(part)
    const rels = parseRelationships(await readText(relsPathOf(part)))
    const images: PptxImage[] = []
    const imageByRel = new Map<string, PptxImage>()
    let notesPart = ''
    let layoutPart = ''
    for (const [relId, rel] of rels) {
      if (/\/notesSlide$/i.test(rel.type)) {
        notesPart = resolvePartPath(part, rel.target) ?? ''
        continue
      }
      if (/\/slideLayout$/i.test(rel.type)) {
        layoutPart = resolvePartPath(part, rel.target) ?? ''
        continue
      }
      if (!/\/image$/i.test(rel.type)) continue
      const mediaPart = resolvePartPath(part, rel.target)
      if (!mediaPart) continue
      const entry = zip.file(mediaPart)
      if (!entry) continue
      const bytes = await entry.async('uint8array')
      if (inlined + bytes.byteLength > MAX_INLINE_BYTES) continue
      inlined += bytes.byteLength
      const image: PptxImage = {
        src: `data:${mimeForPart(mediaPart)};base64,${bytesToBase64(bytes)}`,
        name: mediaPart.split('/').pop() ?? '',
      }
      imageByRel.set(relId, image)
      images.push(image)
    }
    const masterPart = await masterOf(layoutPart, readCached)
    const layout = parseSlideLayout(xml, {
      theme,
      layoutXml: await readCached(layoutPart),
      masterXml: await readCached(masterPart),
      image: (relId) => imageByRel.get(relId),
    })
    slides.push({
      number: slides.length + 1,
      paragraphs: slideParagraphs(xml),
      images,
      notes: notesPart ? notesParagraphs(await readText(notesPart)) : [],
      shapes: layout.shapes,
      ...(layout.background ? { background: layout.background } : {}),
    })
  }

  return {
    slides,
    width,
    height,
    truncated: order.length > MAX_SLIDES,
  }
}

/** 版式部件的关系表里找母版：占位符的几何常常只写在母版上。 */
async function masterOf(
  layoutPart: string,
  read: (path: string) => Promise<string>,
): Promise<string> {
  if (!layoutPart) return 'ppt/slideMasters/slideMaster1.xml'
  const rels = parseRelationships(await read(relsPathOf(layoutPart)))
  for (const rel of rels.values()) {
    if (!/\/slideMaster$/i.test(rel.type)) continue
    const part = resolvePartPath(layoutPart, rel.target)
    if (part) return part
  }
  return 'ppt/slideMasters/slideMaster1.xml'
}

/** Base64 of raw bytes, without depending on `Buffer` or `btoa`. */
export function bytesToBase64(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0
    const second = bytes[index + 1]
    const third = bytes[index + 2]
    out += alphabet.charAt(first >> 2)
    out += alphabet.charAt(((first & 0b11) << 4) | ((second ?? 0) >> 4))
    out += second === undefined ? '=' : alphabet.charAt(((second & 0b1111) << 2) | ((third ?? 0) >> 6))
    out += third === undefined ? '=' : alphabet.charAt(third & 0b111111)
  }
  return out
}

/** Slide aspect ratio, clamped so a corrupt `sldSz` cannot produce a 0-height page. */
export function slideAspect(width: number, height: number): number {
  const ratio = width / height
  if (!Number.isFinite(ratio) || ratio <= 0) return DEFAULT_WIDTH / DEFAULT_HEIGHT
  return Math.min(3, Math.max(0.5, ratio))
}

/** Inches shown next to the page number; EMU is the unit PowerPoint stores. */
export function slideSizeLabel(width: number, height: number): string {
  const w = width > 0 ? width / EMU_PER_INCH : DEFAULT_WIDTH / EMU_PER_INCH
  const h = height > 0 ? height / EMU_PER_INCH : DEFAULT_HEIGHT / EMU_PER_INCH
  return `${w.toFixed(1)} × ${h.toFixed(1)} in`
}

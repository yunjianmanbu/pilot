/**
 * `.pptx` 的 OOXML 读取原语：实体解码、段落提取、关系表、幻灯片顺序。
 *
 * 两处共用同一套解析：渲染进程的预览（`preview/pptx.ts` 画大纲）和主进程
 * 的 `read_file`（`office-text.ts` 只取文字）。两边各写一份的后果是「预览里
 * 有这行字，模型读不到」——所以这里只放纯字符串处理，不碰 DOM 和 Buffer，
 * 主进程与渲染进程都能直接 import。
 */

const MAX_PARAGRAPHS = 400

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/** Decode the five XML entities plus numeric references. */
export function decodeXmlText(value: string): string {
  return String(value ?? '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    return XML_ENTITIES[body.toLowerCase()] ?? whole
  })
}

/**
 * Paragraphs of one slide, in document order.
 *
 * A paragraph is `<a:p>` … `</a:p>`; each visible character sits in an `<a:t>`
 * run, and PowerPoint splits a sentence across runs whenever the formatting
 * changes, so the runs of one paragraph are concatenated. `<a:br/>` becomes a
 * newline inside the paragraph.
 */
export function slideParagraphs(xml: string): string[] {
  const out: string[] = []
  for (const raw of String(xml ?? '').split(/<\/a:p>/)) {
    const runs: string[] = []
    for (const matched of raw.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) {
      runs.push(decodeXmlText(matched[1] ?? ''))
    }
    if (runs.length === 0) continue
    const text = runs.join('').replace(/\u000b/g, '\n').trim()
    if (!text) continue
    out.push(text)
    if (out.length >= MAX_PARAGRAPHS) break
  }
  return out
}

/** Absolute ZIP paths are the only thing we accept from a relationship. */
export function resolvePartPath(fromPart: string, target: string): string | null {
  const clean = String(target ?? '').replace(/\\/g, '/').trim()
  if (!clean || /^[a-z][a-z0-9+.-]*:/i.test(clean)) return null
  const base = fromPart.split('/').slice(0, -1)
  for (const segment of clean.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (base.length === 0) return null
      base.pop()
      continue
    }
    base.push(segment)
  }
  return base.join('/')
}

export interface Relationship {
  type: string
  target: string
}

/** `rId5 → { type, target }` from one `*.rels` part. */
export function parseRelationships(xml: string): Map<string, Relationship> {
  const map = new Map<string, Relationship>()
  for (const matched of String(xml ?? '').matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const attrs = matched[1] ?? ''
    const id = /\bId="([^"]*)"/.exec(attrs)?.[1]
    const target = /\bTarget="([^"]*)"/.exec(attrs)?.[1]
    const type = /\bType="([^"]*)"/.exec(attrs)?.[1] ?? ''
    if (id && target) map.set(id, { type, target: decodeXmlText(target) })
  }
  return map
}

/** Order of the slides as the deck presents them, from `sldIdLst`. */
export function slideOrder(presentationXml: string, rels: Map<string, Relationship>): string[] {
  const order: string[] = []
  for (const matched of String(presentationXml ?? '').matchAll(/<p:sldId\b([^>]*)\/?>/g)) {
    const id = /\br:id="([^"]*)"/.exec(matched[1] ?? '')?.[1]
    const rel = id ? rels.get(id) : undefined
    if (!rel) continue
    const part = resolvePartPath('ppt/presentation.xml', rel.target)
    if (part) order.push(part)
  }
  return order
}

/** Speaker notes of one slide, flattened to plain paragraphs. */
export function notesParagraphs(xml: string): string[] {
  return slideParagraphs(xml).slice(0, 40)
}

/** Zip 路径里的编号（`slide12.xml` → 12），没有编号时为 0。 */
export function slideNumber(path: string): number {
  return Number(/slide(\d+)\.xml$/.exec(path)?.[1] ?? 0)
}

/** 关系表里的 notesSlide 目标（经由该幻灯片的 `_rels`）。 */
export function notesPartOf(
  slidePart: string,
  rels: Map<string, Relationship>,
): string | null {
  for (const rel of rels.values()) {
    if (!/\/notesSlide$/i.test(rel.type)) continue
    const part = resolvePartPath(slidePart, rel.target)
    if (part) return part
  }
  return null
}

/** 关系表里的 slideLayout 目标（经由该幻灯片的 `_rels`）。 */
export function slideLayoutPartOf(
  slidePart: string,
  rels: Map<string, Relationship>,
): string | null {
  for (const rel of rels.values()) {
    if (!/\/slideLayout$/i.test(rel.type)) continue
    const part = resolvePartPath(slidePart, rel.target)
    if (part) return part
  }
  return null
}

/** `ppt/slides/slide3.xml` → `ppt/slides/_rels/slide3.xml.rels`。 */
export function relsPathOf(part: string): string {
  const slash = part.lastIndexOf('/')
  const dir = slash === -1 ? '' : part.slice(0, slash + 1)
  const name = slash === -1 ? part : part.slice(slash + 1)
  return `${dir}_rels/${name}.rels`
}

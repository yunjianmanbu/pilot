/**
 * 文档模型里的内联图片（`data:image/…;base64`）共用的解析工具：取出纯 base64、
 * 扩展名与 MIME，读出原图自身的像素尺寸。DOCX / PPTX / XLSX 导出器都用这一份，
 * 口径一致（模型只收这几种位图，见 `DOC_IMAGE_DATA_URL`）。
 */

export interface DocImageInfo {
  /** 纯 base64（去掉 data URL 前缀）。 */
  base64: string
  /** 规范化扩展名：png / jpg / gif / webp / bmp。 */
  ext: string
  mime: string
}

export interface DocImagePixels {
  width: number
  height: number
}

/** 模型能带的位图类型。 */
const IMAGE_MIME: Record<string, { mime: string; ext: string }> = {
  png: { mime: 'image/png', ext: 'png' },
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  jpg: { mime: 'image/jpeg', ext: 'jpg' },
  gif: { mime: 'image/gif', ext: 'gif' },
  webp: { mime: 'image/webp', ext: 'webp' },
  bmp: { mime: 'image/bmp', ext: 'bmp' },
}

/** 96 dpi 下 1 像素 = 9525 EMU（与导入侧 `pixelSize` 的换算一致）。 */
export const DOC_EMU_PER_PX = 9525

/** 图片没写尺寸、原图尺寸也读不出时的兜底显示尺寸（像素），比例按 4:3 估。 */
export const DOC_IMAGE_FALLBACK_PX: DocImagePixels = { width: 320, height: 240 }

/** 把模型里的图片地址拆成字节：只认内联位图，别的一律 null。 */
export function parseDocImage(src: string | undefined): DocImageInfo | null {
  if (!src) return null
  const match = /^data:image\/([a-z]+);base64,([A-Za-z0-9+/=]+)$/i.exec(src)
  const info = match?.[1] ? IMAGE_MIME[match[1].toLowerCase()] : undefined
  const base64 = match?.[2]
  if (!info || !base64) return null
  return { base64, ext: info.ext, mime: info.mime }
}

/* ------------------------------------------------------------------ */
/* 原图像素尺寸（读图片头，不解整张图）                                   */
/* ------------------------------------------------------------------ */

function readU16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) * 0x100 + (bytes[offset + 1] ?? 0)
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) + (bytes[offset + 1] ?? 0) * 0x100
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return readU16BE(bytes, offset) * 0x10000 + readU16BE(bytes, offset + 2)
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return readU16LE(bytes, offset) + readU16LE(bytes, offset + 2) * 0x10000
}

function readI32LE(bytes: Uint8Array, offset: number): number {
  const value = readU32LE(bytes, offset)
  return value >= 0x80000000 ? value - 0x100000000 : value
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let text = ''
  for (let index = 0; index < length; index += 1) text += String.fromCharCode(bytes[offset + index] ?? 0)
  return text
}

/** 解出 base64 的前若干字节：读图片头只要几十字节，不必把整张图解开。 */
function base64Head(base64: string, maxBytes: number): Uint8Array | null {
  const chars = Math.min(base64.length, Math.ceil(maxBytes / 3) * 4)
  try {
    const binary = atob(base64.slice(0, chars))
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  } catch {
    return null
  }
}

function pngSize(bytes: Uint8Array): DocImagePixels | null {
  if (bytes.length < 24) return null
  // 签名 89 50 4E 47；宽高是 IHDR 块里的两个 32 位大端整数（偏移 16 / 20）
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null
  const width = readU32BE(bytes, 16)
  const height = readU32BE(bytes, 20)
  return width > 0 && height > 0 ? { width, height } : null
}

function gifSize(bytes: Uint8Array): DocImagePixels | null {
  if (bytes.length < 10) return null
  const head = ascii(bytes, 0, 6)
  if (head !== 'GIF87a' && head !== 'GIF89a') return null
  const width = readU16LE(bytes, 6)
  const height = readU16LE(bytes, 8)
  return width > 0 && height > 0 ? { width, height } : null
}

function bmpSize(bytes: Uint8Array): DocImagePixels | null {
  if (bytes.length < 26) return null
  if (bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null // 'BM'
  const width = readI32LE(bytes, 18)
  const height = Math.abs(readI32LE(bytes, 22)) // 高度为负表示自上而下存储
  return width > 0 && height > 0 ? { width, height } : null
}

function webpSize(bytes: Uint8Array): DocImagePixels | null {
  if (bytes.length < 30) return null
  if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return null
  const chunk = ascii(bytes, 12, 4)
  if (chunk === 'VP8 ') {
    // 有损：帧头里 14 位宽、14 位高
    const width = readU16LE(bytes, 26) & 0x3fff
    const height = readU16LE(bytes, 28) & 0x3fff
    return width > 0 && height > 0 ? { width, height } : null
  }
  if (chunk === 'VP8L') {
    // 无损：首字节之后 4 字节，低 14 位宽、高 14 位各减 1
    const bits = readU32LE(bytes, 21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    // 扩展：24 位宽的宽高各减 1
    const width = 1 + (bytes[24] ?? 0) + (bytes[25] ?? 0) * 0x100 + (bytes[26] ?? 0) * 0x10000
    const height = 1 + (bytes[27] ?? 0) + (bytes[28] ?? 0) * 0x100 + (bytes[29] ?? 0) * 0x10000
    return width > 0 && height > 0 ? { width, height } : null
  }
  return null
}

function jpegSize(bytes: Uint8Array): DocImagePixels | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = bytes[offset + 1] ?? 0
    if (marker === 0xff) {
      offset += 1 // 填充字节
      continue
    }
    // 没有长度的标记：SOI、TEM、RST0–7
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    // 到了扫描数据或结尾还没见到 SOF：没有尺寸可读
    if (marker === 0xda || marker === 0xd9) return null
    if (offset + 4 > bytes.length) return null
    const length = readU16BE(bytes, offset + 2)
    if (length < 2) return null
    // SOF0–3 / SOF5–7 / SOF9–11 / SOF13–15（C4 是 DHT、C8 是 JPG、CC 是 DAC）
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (offset + 9 > bytes.length) return null
      const height = readU16BE(bytes, offset + 5)
      const width = readU16BE(bytes, offset + 7)
      return width > 0 && height > 0 ? { width, height } : null
    }
    offset += 2 + length
  }
  return null
}

/** 原图自身的像素尺寸；读不出（损坏、不认识的子格式）时返回 null。 */
export function docImagePixels(base64: string): DocImagePixels | null {
  // 128 KB 足够覆盖带 EXIF 与缩略图的 JPEG 头
  const head = base64Head(base64, 131072)
  if (!head) return null
  return pngSize(head) ?? gifSize(head) ?? bmpSize(head) ?? webpSize(head) ?? jpegSize(head)
}

/**
 * 图片的显示尺寸（像素）：模型写了 width / height 就按它（缺一边按原图比例补），
 * 两边都没写就读原图自身像素，读不出再用兜底尺寸。
 */
export function docImageDisplayPx(
  image: { width?: number; height?: number },
  base64: string,
): DocImagePixels {
  const natural = docImagePixels(base64) ?? DOC_IMAGE_FALLBACK_PX
  const width = typeof image.width === 'number' && image.width > 0 ? image.width : undefined
  const height = typeof image.height === 'number' && image.height > 0 ? image.height : undefined
  if (width !== undefined && height !== undefined) return { width, height }
  if (width !== undefined) return { width, height: Math.max(1, Math.round((width * natural.height) / natural.width)) }
  if (height !== undefined) return { width: Math.max(1, Math.round((height * natural.width) / natural.height)), height }
  return { width: natural.width, height: natural.height }
}

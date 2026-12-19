import { toCents } from './money.js'

/**
 * 把历史版本的发票存档 JSON 迁移到当前版本（v3）。
 * v1：只有 subtotalCents / totalCents，没有 lines、没有 version 字段。
 * v2：有 lines，但每行是 { sku, qty, price }，price 单位是元。
 * v3：每行是 { sku, qty, priceCents, amountCents }。
 */
export function migrateArchive(text) {
  const data = JSON.parse(text)
  const version = data.version ?? 1
  if (version < 1 || version > 3) throw new RangeError('未知的存档版本：' + version)
  if (version === 3) return { ...data }
  if (version === 1) return { ...data, version: 3, lines: [] }

  const lines = (data.lines ?? []).map((line) => {
    const priceCents = toCents(line.price)
    return { sku: line.sku, qty: line.qty, priceCents, amountCents: priceCents * line.qty }
  })
  return { ...data, version: 3, lines }
}

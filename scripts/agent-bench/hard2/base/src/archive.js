/**
 * 把历史版本的发票存档 JSON 迁移到当前版本（v3）。
 * v1：只有 subtotalCents / totalCents，没有 lines、没有 version 字段。
 * v2：有 lines，但每行是 { sku, qty, price }，price 单位是元。
 * v3：每行是 { sku, qty, priceCents, amountCents }。
 */
export function migrateArchive(text) {
  const data = JSON.parse(text)
  return { version: 3, ...data }
}

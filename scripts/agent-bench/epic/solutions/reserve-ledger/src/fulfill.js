import { makeShipment } from './shipment.js'

function reservedMap(book, orderId) {
  const map = new Map()
  for (const row of book.of(orderId)) {
    for (const line of row.lines) map.set(line.sku, (map.get(line.sku) ?? 0) + line.qty)
  }
  return map
}

/** 从该订单的预留里扣掉 sku 的 qty，扣空的行走人、扣空的预留删除。 */
function consume(book, orderId, sku, qty) {
  let left = qty
  for (const row of book.of(orderId)) {
    const line = row.lines.find((item) => item.sku === sku)
    if (!line || left <= 0) continue
    const take = Math.min(left, line.qty)
    left -= take
    const remaining = row.lines
      .filter((item) => item.sku !== sku)
      .map((item) => ({ sku: item.sku, qty: item.qty }))
    if (take < line.qty) remaining.push({ sku, qty: line.qty - take })
    book.remove(row.id)
    if (remaining.length > 0) {
      book.add({
        id: row.id,
        orderId,
        lines: remaining,
        qty: remaining.reduce((acc, item) => acc + item.qty, 0),
      })
    }
  }
}

export function confirmShipment({ inventory, book, order, shipments = [], lines, at } = {}) {
  if (!inventory) throw new RangeError('缺少 inventory')
  if (!book) throw new RangeError('缺少预留账')
  if (!order || typeof order.id !== 'string' || order.id === '') throw new RangeError('订单缺少 id')
  if (!Array.isArray(order.lines) || order.lines.length === 0) throw new RangeError('订单缺少 lines')
  if (!Array.isArray(shipments)) throw new RangeError('shipments 必须是数组')

  const reserved = reservedMap(book, order.id)
  const wanted =
    lines === undefined ? [...reserved.entries()].map(([sku, qty]) => ({ sku, qty })) : lines
  if (!Array.isArray(wanted) || wanted.length === 0) throw new RangeError('发货行不能为空')

  const bySku = new Map(order.lines.map((line) => [line.sku, line]))
  const seen = new Set()
  const packed = wanted.map((line) => {
    if (!line || typeof line.sku !== 'string' || line.sku === '') throw new RangeError('发货行缺少 sku')
    if (!bySku.has(line.sku)) throw new RangeError('订单里没有该行：' + line.sku)
    if (seen.has(line.sku)) throw new RangeError('同一 sku 不能重复：' + line.sku)
    seen.add(line.sku)
    if (!Number.isInteger(line.qty) || line.qty <= 0) {
      throw new RangeError('数量必须是正整数：' + line.sku)
    }
    const have = reserved.get(line.sku) ?? 0
    if (have === 0) throw new RangeError('该行没有预留：' + line.sku)
    if (line.qty > have) throw new RangeError('发货数量超过剩余预留：' + line.sku)
    if (inventory.level(line.sku) < line.qty) throw new Error('insufficient stock: ' + line.sku)
    return { sku: line.sku, qty: line.qty }
  })

  // 校验全过才动库存，任何一行不足都不会留下已扣的库存。
  for (const line of packed) inventory.take(line.sku, line.qty)
  const shipment = makeShipment({ order, lines: packed, at })
  for (const line of packed) consume(book, order.id, line.sku, line.qty)
  return { shipment, shipments: [...shipments, shipment], book }
}

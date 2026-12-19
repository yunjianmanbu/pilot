/** 发货单：引用订单的若干行，可分批发。只做数据校验，不碰库存。 */

let nextId = 1

export function makeShipment({ order, lines, at = '2026-01-01T00:00:00.000Z' }) {
  if (!order || typeof order.id !== 'string' || order.id === '') {
    throw new RangeError('发货单缺少订单')
  }
  if (!Array.isArray(lines) || lines.length === 0) throw new RangeError('发货单至少要有一行')
  const bySku = new Map(order.lines.map((line) => [line.sku, line]))
  const seen = new Set()
  const packed = lines.map((line) => {
    if (!line || typeof line.sku !== 'string' || line.sku === '') {
      throw new RangeError('发货行缺少 sku')
    }
    const source = bySku.get(line.sku)
    if (!source) throw new RangeError('订单里没有该行：' + line.sku)
    if (seen.has(line.sku)) throw new RangeError('同一 sku 不能重复：' + line.sku)
    seen.add(line.sku)
    if (!Number.isInteger(line.qty) || line.qty <= 0) {
      throw new RangeError('数量必须是正整数：' + line.sku)
    }
    if (line.qty > source.qty) throw new RangeError('发货数量超过订购数量：' + line.sku)
    return { sku: line.sku, qty: line.qty, cents: source.cents }
  })
  return {
    id: 's' + nextId++,
    orderId: order.id,
    at,
    lines: packed,
    qty: packed.reduce((acc, line) => acc + line.qty, 0),
  }
}

/** 已发数量按 sku 汇总；同 sku 多张发货单累加。 */
export function shippedQty(shipments, sku) {
  let total = 0
  for (const shipment of shipments) {
    for (const line of shipment.lines) if (line.sku === sku) total += line.qty
  }
  return total
}

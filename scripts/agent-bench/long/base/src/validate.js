export function validateLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) throw new RangeError('订单至少要有一行')
  const seen = new Set()
  for (const line of lines) {
    if (!line || typeof line.sku !== 'string' || line.sku === '') throw new RangeError('行缺少 sku')
    if (!Number.isInteger(line.qty) || line.qty <= 0) throw new RangeError('数量必须是正整数：' + line.sku)
    if (seen.has(line.sku)) throw new RangeError('同一 sku 不能重复：' + line.sku)
    seen.add(line.sku)
  }
  return true
}

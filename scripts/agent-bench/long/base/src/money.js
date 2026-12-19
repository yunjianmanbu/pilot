/** 金额一律用整数分表示，汇率、税率一律用整数基点（万分之一）。 */

export function toCents(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('金额必须是有限数：' + value)
    return Math.round(value)
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim())
  throw new RangeError('金额无法解析：' + String(value))
}

export function sum(values) {
  let total = 0
  for (const value of values) total += value
  return total
}

export function format(cents) {
  const sign = cents < 0 ? '-' : ''
  const abs = Math.abs(Math.trunc(cents))
  return sign + Math.floor(abs / 100) + '.' + String(abs % 100).padStart(2, '0')
}

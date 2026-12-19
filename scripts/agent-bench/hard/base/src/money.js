/**
 * 金额一律以「分」为单位做整数运算，避免浮点误差。
 */

/** 元 → 分，四舍五入到分。 */
export function toCents(amount) {
  return Math.round(amount * 100)
}

/** 分 → 元。 */
export function fromCents(cents) {
  return cents / 100
}

/** 把分格式化成两位小数字符串。 */
export function formatCents(cents) {
  const sign = cents < 0 ? '-' : ''
  return sign + (Math.abs(cents) / 100).toFixed(2)
}

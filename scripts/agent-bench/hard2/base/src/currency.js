/** 各币种最小单位的小数位数：JPY 无小数，KWD 三位小数。 */
export const MINOR_UNITS = {
  JPY: 0,
  CNY: 2,
  USD: 2,
  KWD: 3,
}

/** 元 → 最小单位（整数分/日元/第纳尔）。 */
export function toMinor(amount, currency) {
  const digits = MINOR_UNITS[currency]
  if (digits === undefined) throw new RangeError('未知币种：' + currency)
  return Math.round(amount * 10 ** digits)
}

/** 最小单位 → 元。 */
export function fromMinor(minor, currency) {
  const digits = MINOR_UNITS[currency]
  if (digits === undefined) throw new RangeError('未知币种：' + currency)
  return minor / 10 ** digits
}

/**
 * 汇率换算：rate 表示「1 单位 to 币值多少单位 from 币」。
 * 入参出参都是最小单位整数。
 */
export function convert(minor, from, to, rate) {
  return Math.round(minor * rate)
}

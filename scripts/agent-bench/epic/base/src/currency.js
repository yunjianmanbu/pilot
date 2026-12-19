/**
 * 多币种汇率：一律整数基点（万分之一）。
 *
 * 1 单位该币种 = rateBp / 10000 单位本位币（CNY 为 10000，即 1:1）。
 * 换算是**逐笔**四舍五入到分，不是先合并小计再乘比率——合并会改变尾差。
 */
export const CURRENCIES = { CNY: 10000, USD: 71500, EUR: 78000, JPY: 470 }

export function rateBp(currency) {
  if (!(currency in CURRENCIES)) throw new RangeError('未知币种：' + currency)
  return CURRENCIES[currency]
}

/** 单笔金额换算：ratio = 源基点 / 目标基点。 */
export function convert(cents, from, to = 'CNY') {
  if (!Number.isInteger(cents)) throw new RangeError('金额必须是整数分：' + cents)
  return Math.round((cents * rateBp(from)) / rateBp(to))
}

/** 批量换算：逐笔四舍五入后原序返回，长度与入参一致。 */
export function convertEach(values, from, to = 'CNY') {
  if (!Array.isArray(values)) throw new RangeError('待换算金额必须是数组')
  return values.map((value) => convert(value, from, to))
}

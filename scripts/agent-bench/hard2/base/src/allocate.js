/**
 * 把一笔金额按权重分摊到多份，单位：分。
 * 返回与 weights 等长的整数数组。
 */
export function allocate(totalCents, weights) {
  const sum = weights.reduce((acc, w) => acc + w, 0)
  return weights.map((w) => Math.floor((totalCents * w) / sum))
}

/** 客户赊账账本：额度与已用额度都是整数分。 */

export function createCustomers(initial = []) {
  const rows = new Map()
  for (const row of initial) {
    if (!row || typeof row.id !== 'string' || row.id === '') throw new RangeError('客户缺少 id')
    if (!Number.isInteger(row.creditLimitCents) || row.creditLimitCents < 0) {
      throw new RangeError('额度必须是非负整数分：' + row.id)
    }
    if (rows.has(row.id)) throw new RangeError('客户重复：' + row.id)
    rows.set(row.id, { id: row.id, creditLimitCents: row.creditLimitCents, usedCents: 0 })
  }

  const read = (id) => {
    const row = rows.get(id)
    if (!row) throw new RangeError('未知客户：' + id)
    return row
  }

  const api = {
    get: (id) => ({ ...read(id) }),
    availableCents: (id) => {
      const row = read(id)
      return row.creditLimitCents - row.usedCents
    },
    /** 记账占用额度；超出可用额度时抛错且不改动任何字段。 */
    charge(id, cents) {
      if (!Number.isInteger(cents) || cents <= 0) throw new RangeError('金额必须是正整数分：' + cents)
      const row = read(id)
      if (row.usedCents + cents > row.creditLimitCents) {
        throw new Error('credit limit exceeded: ' + id)
      }
      row.usedCents += cents
      return { ...row }
    },
    /** 还款释放额度；还款额不得超过已用额度。 */
    pay(id, cents) {
      if (!Number.isInteger(cents) || cents <= 0) throw new RangeError('金额必须是正整数分：' + cents)
      const row = read(id)
      if (cents > row.usedCents) throw new RangeError('还款额超过已用额度：' + id)
      row.usedCents -= cents
      return { ...row }
    },
    list: () => [...rows.values()].map((row) => ({ ...row })),
  }
  return api
}

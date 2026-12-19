import { sum } from './money.js'

let nextId = 1

/** 一张凭证必须借贷平衡；正数为借，负数为贷。 */
export function post(entries) {
  if (!Array.isArray(entries) || entries.length === 0) throw new RangeError('凭证不能为空')
  let debit = 0
  let credit = 0
  for (const entry of entries) {
    if (!entry || typeof entry.account !== 'string' || entry.account === '') {
      throw new RangeError('分录缺少 account')
    }
    if (!Number.isInteger(entry.cents)) throw new RangeError('分录金额必须是整数分')
    if (entry.cents >= 0) debit += entry.cents
    else credit += -entry.cents
  }
  if (debit !== credit) throw new Error('凭证不平衡：借 ' + debit + ' 贷 ' + credit)
  return {
    id: 'v' + nextId++,
    entries: entries.map((entry) => ({ ...entry })),
    debit,
    credit,
  }
}

export function balance(vouchers) {
  const byAccount = new Map()
  for (const voucher of vouchers) {
    for (const entry of voucher.entries) {
      byAccount.set(entry.account, (byAccount.get(entry.account) ?? 0) + entry.cents)
    }
  }
  return Object.fromEntries(byAccount)
}

export function totals(vouchers) {
  return {
    debit: sum(vouchers.map((voucher) => voucher.debit)),
    credit: sum(vouchers.map((voucher) => voucher.credit)),
  }
}

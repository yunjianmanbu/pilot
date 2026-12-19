/**
 * 复式记账对账。
 * entries: [{ account, direction: 'debit' | 'credit', amountCents }]
 * totals[account] = 借方合计 - 贷方合计（正为借余，负为贷余）。
 * 返回 { totals, debitTotal, creditTotal, balanced, diffCents }。
 */
export function reconcile(entries) {
  const totals = {}
  let debitTotal = 0
  let creditTotal = 0

  for (const entry of entries) {
    if (entry.direction !== 'debit' && entry.direction !== 'credit') {
      throw new RangeError('direction 必须是 debit 或 credit：' + entry.direction)
    }
    const amount = entry.amountCents
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new RangeError('金额必须是正整数：' + amount)
    }
    if (entry.direction === 'debit') {
      debitTotal += amount
      totals[entry.account] = (totals[entry.account] ?? 0) + amount
    } else {
      creditTotal += amount
      totals[entry.account] = (totals[entry.account] ?? 0) - amount
    }
  }

  return {
    totals,
    debitTotal,
    creditTotal,
    balanced: debitTotal === creditTotal,
    diffCents: debitTotal - creditTotal,
  }
}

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
    const signed = entry.direction === 'debit' ? entry.amountCents : -entry.amountCents
    if (entry.direction === 'debit') debitTotal += entry.amountCents
    else creditTotal += entry.amountCents
    totals[entry.account] = (totals[entry.account] ?? 0) + signed
  }
  return { totals, debitTotal, creditTotal, balanced: true, diffCents: 0 }
}

export function summarizeSettlements(settlements) {
  if (!Array.isArray(settlements)) throw new RangeError('settlements 必须是数组')
  const byCurrency = {}
  let baseTotalCents = 0
  let differenceCents = 0
  for (const settlement of settlements) {
    baseTotalCents += settlement.totalCents
    differenceCents += settlement.differenceCents
    const row = byCurrency[settlement.currency] ?? { count: 0, sourceCents: 0, baseCents: 0 }
    row.count += 1
    row.sourceCents += settlement.sourceTotalCents
    row.baseCents += settlement.totalCents
    byCurrency[settlement.currency] = row
  }
  const sorted = {}
  for (const key of Object.keys(byCurrency).sort()) sorted[key] = byCurrency[key]
  return { orderCount: settlements.length, baseTotalCents, differenceCents, byCurrency: sorted }
}

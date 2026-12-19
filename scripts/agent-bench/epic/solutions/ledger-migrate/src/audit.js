import { totals } from './journal.js'
import { verifyArchive } from './archive.js'

export function auditArchive(archive) {
  const verified = verifyArchive(archive)
  const rows = new Map()
  for (const entry of archive.entries) {
    const row = rows.get(entry.kind) ?? { count: 0, cents: 0 }
    row.count += 1
    row.cents += entry.cents
    rows.set(entry.kind, row)
  }
  const byKind = {}
  for (const kind of [...rows.keys()].sort()) byKind[kind] = rows.get(kind)
  return { count: verified.count, totalCents: verified.totalCents, byKind }
}

export function assertBalanced(vouchers) {
  if (!Array.isArray(vouchers)) throw new RangeError('vouchers 必须是数组')
  const { debit, credit } = totals(vouchers)
  if (debit !== credit) throw new Error('unbalanced: 借 ' + debit + ' 贷 ' + credit)
  return { ok: true, debit, credit }
}

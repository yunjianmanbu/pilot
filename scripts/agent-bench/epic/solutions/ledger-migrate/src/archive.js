import { EVENT_TYPES } from './events.js'

/** 元字符串直接拆成整数分，不经过浮点：'0.29' 必须是 29 而不是 28.999…。 */
function yuanToCents(text) {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(text)
  if (!match) throw new RangeError('金额无法解析：' + String(text))
  const sign = match[1] === '-' ? -1 : 1
  const yuan = Number(match[2])
  const frac = (match[3] ?? '').padEnd(2, '0')
  return sign * (yuan * 100 + Number(frac))
}

export function migrateEntry(entry, seq) {
  if (!entry || typeof entry !== 'object') throw new RangeError('条目必须是对象')
  const id = entry.id
  if (typeof id !== 'string' || id === '') throw new RangeError('条目缺少 id')
  if (!Number.isInteger(seq) || seq <= 0) throw new RangeError('seq 必须是正整数：' + seq)
  if (!EVENT_TYPES.includes(entry.kind)) throw new RangeError('未知事件类型：' + entry.kind)

  const hasAmount = entry.amount !== undefined
  const hasCents = entry.cents !== undefined
  if (hasAmount === hasCents) throw new RangeError('条目必须且只能有 amount 或 cents：' + id)

  if (hasCents) {
    if (!Number.isInteger(entry.cents)) throw new RangeError('cents 必须是整数分：' + id)
    if (typeof entry.at !== 'string' || entry.at === '') throw new RangeError('条目缺少 at：' + id)
    return { id, cents: entry.cents, at: entry.at, kind: entry.kind, seq }
  }

  if (typeof entry.amount !== 'string') throw new RangeError('amount 必须是元字符串：' + id)
  if (typeof entry.ts !== 'string' || entry.ts === '') throw new RangeError('条目缺少 ts：' + id)
  return { id, cents: yuanToCents(entry.amount), at: entry.ts, kind: entry.kind, seq }
}

export function migrateArchive(archive) {
  if (!archive || typeof archive !== 'object') throw new RangeError('档案必须是对象')
  if (archive.version !== 1 && archive.version !== 2) {
    throw new RangeError('未知档案版本：' + archive.version)
  }
  if (!Array.isArray(archive.entries)) throw new RangeError('entries 必须是数组')
  const entries = []
  let migrated = 0
  let skipped = 0
  archive.entries.forEach((entry, index) => {
    // 先判形态再迁移：migrateEntry 会把两种形态都校验一遍。
    const fromV1 = Boolean(entry) && entry.amount !== undefined && entry.cents === undefined
    const next = migrateEntry(entry, index + 1)
    if (fromV1) migrated += 1
    else skipped += 1
    entries.push(next)
  })
  return { version: 2, entries, migrated, skipped }
}

export function verifyArchive(archive) {
  if (!archive || !Array.isArray(archive.entries)) throw new RangeError('entries 必须是数组')
  const seen = new Set()
  let totalCents = 0
  archive.entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new RangeError('条目必须是对象')
    if (entry.seq !== index + 1) {
      throw new Error('seq 不连续：期望 ' + (index + 1) + '，实际 ' + entry.seq)
    }
    if (seen.has(entry.id)) throw new Error('duplicate id: ' + entry.id)
    seen.add(entry.id)
    if (!Number.isInteger(entry.cents)) throw new RangeError('cents 必须是整数分：' + entry.id)
    totalCents += entry.cents
  })
  return { ok: true, count: archive.entries.length, totalCents }
}

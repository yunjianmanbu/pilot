import { EVENT_TYPES } from './events.js'

export function auditEvents(events) {
  if (!Array.isArray(events)) throw new RangeError('events 必须是数组')
  const unknownTypes = []
  const seqs = []
  const seen = new Map()
  let outOfOrder = false
  let prev = null
  let lastSeq = 0

  for (const event of events) {
    const type = event && event.type
    if (!EVENT_TYPES.includes(type) && !unknownTypes.includes(type)) unknownTypes.push(type)
    const seq = event && event.seq
    if (!Number.isInteger(seq)) {
      if (!unknownTypes.includes('<bad seq>')) unknownTypes.push('<bad seq>')
      continue
    }
    if (prev !== null && seq <= prev) outOfOrder = true
    prev = seq
    lastSeq = seq
    seqs.push(seq)
    seen.set(seq, (seen.get(seq) ?? 0) + 1)
  }

  const duplicates = [...seen.entries()]
    .filter(([, count]) => count > 1)
    .map(([seq]) => seq)
    .sort((a, b) => a - b)

  const gaps = []
  for (let i = 1; i < seqs.length && gaps.length < 10; i += 1) {
    const diff = seqs[i] - seqs[i - 1]
    if (diff <= 1) continue
    for (let miss = seqs[i - 1] + 1; miss < seqs[i] && gaps.length < 10; miss += 1) gaps.push(miss)
  }
  gaps.sort((a, b) => a - b)

  return { total: events.length, duplicates, gaps, unknownTypes, outOfOrder, lastSeq }
}

let nextSeq = 1

export const EVENT_TYPES = ['order.placed', 'stock.taken', 'stock.restored', 'entry.posted']

/** at 由调用方传入，缺省用固定时间戳，保证同一输入得到同一输出。 */
export function makeEvent(type, payload, at = '2026-01-01T00:00:00.000Z') {
  if (!EVENT_TYPES.includes(type)) throw new RangeError('未知事件类型：' + type)
  return { seq: nextSeq++, type, at, payload }
}

/** 追加式日志：返回新数组，不改动入参。 */
export function append(log, event) {
  const next = Array.isArray(log) ? log.slice() : []
  next.push(event)
  return next
}

export function count(log, type) {
  return (Array.isArray(log) ? log : []).filter((event) => event && event.type === type).length
}

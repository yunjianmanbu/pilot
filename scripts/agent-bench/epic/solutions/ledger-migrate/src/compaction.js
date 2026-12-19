import { replay } from './replaylog.js'

/** 快照 + 尾部必须等价于全量重放；切点取 1..events.length。 */
export function compact(events, at) {
  if (!Array.isArray(events)) throw new RangeError('events 必须是数组')
  if (!Number.isInteger(at) || at < 1 || at > events.length) {
    throw new RangeError('切点必须落在 1..' + events.length + '：' + at)
  }
  const { state } = replay(events.slice(0, at))
  return { snapshot: { seq: at, state }, rest: events.slice(at) }
}

/**
 * 直接接受 compact() 的返回值：它的尾部字段叫 rest，不是 events。
 */
export function restore({ snapshot, events, rest } = {}) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new RangeError('缺少快照')
  }
  if (!Number.isInteger(snapshot.seq)) throw new RangeError('快照缺少 seq')
  if (!snapshot.state || typeof snapshot.state !== 'object' || Array.isArray(snapshot.state)) {
    throw new RangeError('快照缺少 state')
  }
  const tail = events === undefined ? rest : events
  if (!Array.isArray(tail)) throw new RangeError('events 必须是数组')
  return replay(tail, { initial: snapshot.state })
}

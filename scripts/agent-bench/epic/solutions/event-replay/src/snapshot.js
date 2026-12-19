import { replayEvents } from './replay.js'

function clone(value) {
  return value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value
}

function assertState(fields, label) {
  if (!fields || typeof fields !== 'object') throw new RangeError(label + '必须是对象')
  if (!fields.stock || typeof fields.stock !== 'object' || Array.isArray(fields.stock)) {
    throw new RangeError(label + '缺少 stock')
  }
  if (!Array.isArray(fields.orders)) throw new RangeError(label + '缺少 orders')
  if (!Array.isArray(fields.journal)) throw new RangeError(label + '缺少 journal')
}

export function takeSnapshot(state) {
  assertState(state, '状态')
  return {
    version: 1,
    stock: clone(state.stock),
    orders: clone(state.orders),
    journal: clone(state.journal),
  }
}

export function restoreSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || snapshot.version !== 1) {
    throw new RangeError('快照版本不支持')
  }
  assertState(snapshot, '快照')
  return { stock: clone(snapshot.stock), orders: clone(snapshot.orders), journal: clone(snapshot.journal) }
}

export function rebuildFromSnapshot({ snapshot, events } = {}) {
  const base = restoreSnapshot(snapshot)
  return replayEvents(events, { snapshot: base })
}

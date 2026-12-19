/** 内存键值仓：写入即深拷贝，快照可以原样回滚。刻意不带任何 I/O。 */

function clone(value) {
  return value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value
}

export function createStore(initial = {}) {
  let state = clone(initial)

  const api = {
    get: (key) => clone(state[key]),
    has: (key) => Object.prototype.hasOwnProperty.call(state, key),
    set(key, value) {
      if (typeof key !== 'string' || key === '') throw new RangeError('键必须是非空字符串')
      state = { ...state, [key]: clone(value) }
      return api
    },
    delete(key) {
      const next = { ...state }
      delete next[key]
      state = next
      return api
    },
    keys: () => Object.keys(state).sort(),
    snapshot: () => clone(state),
    restore(snapshot) {
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        throw new RangeError('快照必须是对象')
      }
      state = clone(snapshot)
      return api
    },
  }
  return api
}

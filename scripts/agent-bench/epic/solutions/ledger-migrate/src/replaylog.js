/** 事件流重放：只读入参，先算完再一次性返回，出错不会留下半成品状态。 */

function emptyState() {
  return { orders: {}, totalCents: 0, stock: {}, balances: {} }
}

function cloneRow(value) {
  return value && typeof value === 'object' ? { ...value } : {}
}

export function replay(events, { initial = {} } = {}) {
  if (!Array.isArray(events)) throw new RangeError('events 必须是数组')
  if (initial === null || typeof initial !== 'object' || Array.isArray(initial)) {
    throw new RangeError('initial 必须是对象')
  }
  const state = emptyState()
  state.orders = cloneRow(initial.orders)
  state.stock = cloneRow(initial.stock)
  state.balances = cloneRow(initial.balances)
  state.totalCents = Number.isInteger(initial.totalCents) ? initial.totalCents : 0

  let applied = 0
  for (const event of events) {
    if (!event || typeof event.type !== 'string') throw new RangeError('事件缺少 type')
    const payload = event.payload ?? {}

    if (event.type === 'order.placed') {
      if (typeof payload.orderId !== 'string' || payload.orderId === '') {
        throw new RangeError('order.placed 缺少 orderId')
      }
      if (!Number.isInteger(payload.totalCents)) {
        throw new RangeError('order.placed 的 totalCents 必须是整数分')
      }
      state.orders[payload.orderId] = payload.totalCents
      state.totalCents += payload.totalCents
    } else if (event.type === 'stock.taken' || event.type === 'stock.restored') {
      if (typeof payload.sku !== 'string' || payload.sku === '') {
        throw new RangeError(event.type + ' 缺少 sku')
      }
      if (!Number.isInteger(payload.qty) || payload.qty <= 0) {
        throw new RangeError(event.type + ' 的 qty 必须是正整数')
      }
      const base = state.stock[payload.sku] ?? 0
      state.stock[payload.sku] = event.type === 'stock.taken' ? base - payload.qty : base + payload.qty
    } else if (event.type === 'entry.posted') {
      if (typeof payload.account !== 'string' || payload.account === '') {
        throw new RangeError('entry.posted 缺少 account')
      }
      if (!Number.isInteger(payload.cents)) {
        throw new RangeError('entry.posted 的 cents 必须是整数分')
      }
      state.balances[payload.account] = (state.balances[payload.account] ?? 0) + payload.cents
    } else {
      throw new RangeError('未知事件类型：' + event.type)
    }
    applied += 1
  }
  return { state, applied }
}

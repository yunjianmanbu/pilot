import { toCents } from './money.js'

/** 购物车：按首次出现顺序保存商品行，同 SKU 合并。 */
export class Cart {
  constructor() {
    this.items = []
  }

  /** 加入一件商品；同 SKU 合并数量，单价取最新一次传入值。 */
  addItem(item) {
    const qty = item.qty ?? 1
    if (qty <= 0) return this
    const existing = this.items.find((row) => row.sku === item.sku)
    if (existing) {
      existing.qty += qty
      existing.price = item.price ?? existing.price
    } else {
      this.items.push({ sku: item.sku, price: item.price ?? 0, qty })
    }
    return this
  }

  /** 直接改写某个 SKU 的数量；不存在忽略，非正数删除该行。 */
  setQuantity(sku, qty) {
    const existing = this.items.find((row) => row.sku === sku)
    if (!existing) return this
    if (qty <= 0) {
      this.items = this.items.filter((row) => row.sku !== sku)
      return this
    }
    existing.qty = qty
    return this
  }

  /** 按 SKU 删除整行。 */
  removeItem(sku) {
    this.items = this.items.filter((item) => item.sku !== sku)
    return this
  }

  /** 结算用的行视图。 */
  lines() {
    return this.items
      .filter((item) => item.qty > 0)
      .map((item) => {
        const priceCents = toCents(item.price)
        return {
          sku: item.sku,
          qty: item.qty,
          priceCents,
          amountCents: priceCents * item.qty,
        }
      })
  }
}

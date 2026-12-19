import { toCents } from './money.js'

/** 购物车：按加入顺序保存商品行。 */
export class Cart {
  constructor() {
    this.items = []
  }

  /** 加入一件商品。 */
  addItem(item) {
    this.items.push({
      sku: item.sku,
      price: item.price ?? 0,
      qty: item.qty ?? 1,
      category: item.category ?? 'general',
    })
    return this
  }

  /** 直接改写某个 SKU 的数量。 */
  setQuantity(sku, qty) {
    for (const item of this.items) {
      if (item.sku === sku) item.qty = qty
    }
    return this
  }

  /** 按 SKU 删除整行。 */
  removeItem(sku) {
    this.items = this.items.filter((item) => item.sku !== sku)
    return this
  }

  /** 结算用的行视图。 */
  lines() {
    return this.items.map((item) => {
      const priceCents = toCents(item.price)
      return {
        sku: item.sku,
        category: item.category ?? 'general',
        qty: item.qty,
        priceCents,
        amountCents: priceCents * item.qty,
      }
    })
  }
}

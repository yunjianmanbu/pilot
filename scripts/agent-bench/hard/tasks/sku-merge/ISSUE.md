# Issue：同款商品没有合并，数量改成 0 还留在购物车里

购物车（src/cart.js）要求：

1. addItem 时若已存在相同 sku 的行，不新增行：数量相加，单价取最新一次传入的 price，位置保持该 sku 首次出现的位置。
2. addItem 传入 qty <= 0 时忽略这次调用，不新增也不修改任何行。
3. setQuantity(sku, qty)：sku 不存在时忽略且不抛错；qty <= 0 时删除该行。
4. lines() 不返回 qty <= 0 的行；每行 amountCents = priceCents × qty，priceCents 由 toCents(price) 得到。
5. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由隐藏测试判定，全部用例通过才算解决。

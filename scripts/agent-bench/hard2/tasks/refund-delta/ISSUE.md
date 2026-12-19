# Issue：部分退货按单价退款，与重算后的发票对不上

src/refund.js 的 partialRefund 现在用「单价 × 退货数量」当退款额，但阶梯折扣和优惠券是按整张购物车算的：
退掉一行后剩余购物车会重新计算折扣，按单价退会把钱退多，账上多出来的差额无处安放。

要求（实现要复用 src/invoice.js 的 buildInvoice，不要自己另算折扣和税）：

1. 退款额必须用差额法：refundCents = 原发票 totalCents - 剩余购物车重算的 totalCents。
2. 剩余购物车 = 原购物车减去该行的 qty 件；该行数量减到 0 时从剩余购物车中删掉整行。
3. 返回值必须包含四个字段：
   - refundCents：退款额；
   - remainingCents：剩余购物车重算的 totalCents（必须等于 remainingInvoice.totalCents）；
   - invoice：原发票（语义不变，仍是退货前的完整发票）；
   - remainingInvoice：剩余购物车重算出来的发票。
4. sku 不存在、qty 不是正整数、qty 大于该行数量时抛 RangeError。
5. partialRefund 不得修改传入的 cart（调用后 cart.lines() 与调用前一致）。
6. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由隐藏测试判定。

---

Powered by Pilot

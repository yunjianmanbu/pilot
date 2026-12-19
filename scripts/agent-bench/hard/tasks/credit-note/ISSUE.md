# Issue：需要生成冲销单（信用单），金额必须与发票精确抵消

退款时系统要生成一张冲销单，与原始发票一起入账，账目合计必须精确归零。

1. `src/invoice.js` 必须新增导出 `buildCreditNote(invoice)`，参数是 `buildInvoice` 的返回值。
2. 冲销单结构：`region`、`couponPercent` 原样拷贝；`lines` 每行保留 `sku`、`qty`、`priceCents`，
   但 `amountCents` 取原值的相反数；`subtotalCents`、`tierCents`、`couponCents`、`discountCents`、
   `taxCents`、`totalCents` 全部取原值的相反数。
3. 必须**精确抵消**：对任意发票，`invoice.totalCents + credit.totalCents === 0`，
   且上面每个金额字段都满足「原值 + 冲销值 === 0」。不能重新计算，只能取反。
4. 所有金额必须是普通数字：金额为 0 的字段不得出现 `-0`（`Object.is(value, -0)` 必须为 false）。
5. `buildCreditNote` 不得修改传入的 invoice（调用前后深度相等）。
6. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由你看不到的隐藏测试判定，全部用例通过才算解决。

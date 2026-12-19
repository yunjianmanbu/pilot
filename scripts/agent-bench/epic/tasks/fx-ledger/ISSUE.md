# Issue：外币订单结算与期末重估（长程：六个阶段、跨五个模块）

海外门店已经能下单，但账还是单币种记的：外币订单的金额直接被当成本位币入账，汇率一动应收就失真。
请补上「逐行换算 + 尾差归集 + 期末重估 + 按币种汇总 + 额度占用重放」，并保证尾差可解释。

## 阶段 1：新增 `src/fx.js`

1. 导出 `fxLines(order, { currency, to = 'CNY' })`：返回与 `order.lines` 等长的数组，每项 `{ sku, qty, cents }`，
   `cents = convert(order.lines[i].cents * order.lines[i].qty, currency, to)`（复用 `src/currency.js` 的 `convert`）。
   **必须逐行换算后再求和，不得先把小计合并成整单再乘比率。**
2. 导出 `fxTotals(order, { currency, to = 'CNY' })`，返回
   `{ lineCents, grossCents, discountedCents, taxCents, totalCents }`：
   - `lineCents` 为 `fxLines` 结果的 `cents` 数组；
   - `grossCents = Σ lineCents`；
   - `ratio = rateBp(currency) / rateBp(to)`；
   - `discountedCents = Math.round(order.discountCents * ratio)`；
   - `taxCents = Math.round(order.taxCents * ratio)`；
   - `totalCents = grossCents - discountedCents + taxCents`。
3. 导出 `fxRatio(currency, to = 'CNY')`，返回 `rateBp(currency) / rateBp(to)`。
4. 以下情况抛 `RangeError`：`order` 缺少非空 `lines` 数组；`to !== 'CNY'`（只支持结转本位币）；
   `currency === to`（同币种无需换算）；未知币种（由 `rateBp` 抛出即可）。

## 阶段 2：新增 `src/settle.js`

5. 导出 `settleOrder({ order, currency, journal = [], to = 'CNY' })`，返回 `{ settlement, journal }`。
6. `settlement` 字段固定为
   `{ orderId, currency, to, sourceTotalCents, lineCents, grossCents, discountedCents, taxCents, totalCents, differenceCents, voucher }`：
   - `sourceTotalCents` 是 `order.totalCents`；
   - `lineCents` 到 `totalCents` 取 `fxTotals` 的结果；
   - `differenceCents = totalCents - Math.round(order.totalCents * ratio)`；
   - `voucher` 用 `src/journal.js` 的 `post()` 生成，分录顺序固定：
     `receivable = totalCents`、`revenue = -(grossCents - discountedCents)`、`tax_payable = -taxCents`。
7. 返回的 `journal` 是追加后的**新数组**，入参不得被改动。
8. 导出 `settleOrders({ orders, currency, journal = [], to = 'CNY' })`：按 `orders` 顺序逐单结算，返回
   `{ settlements, journal }`。**任何一单抛错时整批不产生凭证**（入参 `journal` 原样保留、不返回半成品）。

## 阶段 3：新增 `src/revalue.js`

9. 导出 `revalue({ settlements, rates, journal = [], to = 'CNY' })`：
   - `rates` 是币种到基点的映射，必须同时包含 `to` 与每条结算的 `currency`，缺一抛 `RangeError`；
   - 每条结算的新金额 `newCents = Math.round(sourceTotalCents * rates[currency] / rates[to])`；
   - `deltaCents = Σ (newCents - settlement.totalCents)`；
   - `deltaCents !== 0` 时用 `post()` 生成**一条**凭证：
     `[{ account: 'receivable', cents: deltaCents }, { account: 'exchange_gain', cents: -deltaCents }]`；
     `deltaCents === 0` 时**不生成**凭证，`voucher` 为 `null`。
   - 返回 `{ journal, deltaCents, voucher }`，`journal` 为新数组。

## 阶段 4：新增 `src/fxreport.js`

10. 导出 `summarizeSettlements(settlements)`，返回
    `{ orderCount, baseTotalCents, differenceCents, byCurrency }`：
    - `orderCount` 是结算条数；
    - `baseTotalCents = Σ totalCents`；`differenceCents = Σ differenceCents`；
    - `byCurrency` 的键是币种，**按字母升序**；每个值是 `{ count, sourceCents, baseCents }`。

## 阶段 5：新增 `src/fxledger.js`

11. 导出 `applySettlements({ settlements, customers })`：按客户汇总 `totalCents` 后占用额度
    （`customerId` 取 `settlement.customerId`，缺省 `'default'`），返回 `{ charged }`（charged 为结算条数）。
    **任一客户额度不足时整体不占用**，并抛出信息含 `credit limit exceeded` 的 `Error`。
12. 导出 `replaySettlements({ settlements, journal = [] })`：按顺序把每条结算的 `voucher` 追加进日志，
    返回 `{ journal, totalCents }`；`totalCents = Σ totalCents`。同一批结算重放两次，两次得到的 `journal` 长度相同。
    **任一条结算缺少 `voucher`（为 `null`/`undefined`）时抛 `RangeError`，且不返回半成品日志。**

## 阶段 6：约束

13. 不许修改 `test/` 下的可见测试，不许引入依赖，原有可见测试必须继续通过。
14. 金额一律整数分；所有换算逐笔四舍五入，不出现浮点落库。

验收由你看不到的隐藏测试判定，全部用例通过才算解决。

---

Powered by Pilot

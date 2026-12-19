# Issue：多币种结算与尾差分摊（长程：多阶段、跨五个模块）

现在订单只支持人民币，且总额与行金额之间没有可分摊的关系，报表做不了按行核算。
请补上币种换算与尾差分摊，并保证跨模块的恒等式成立。

## 阶段 1：新增币种模块 `src/currency.js`

1. 导出 `RATES_BP`，值必须是 `{ CNY: 10000, USD: 72000, JPY: 480 }`
   （含义：1 单位外币 = `rateBp / 10000` 元人民币）。
2. 导出 `toCny(foreignCents, currency)`：按上面的汇率换算成人民币**分**，四舍五入到分。
   金额不是整数时抛 `RangeError`；未知币种抛 `RangeError`。

## 阶段 2：新增分摊模块 `src/allocate.js`

3. 导出 `allocate(totalCents, weights)`，返回与 `weights` 等长的整数数组，
   **各元素之和必须恒等于 `totalCents`**。
4. 用最大余数法：先按权重取整份额，剩余的分逐分补；余数大的先补，余数相同按下标升序。
5. `totalCents` 不是非负整数、`weights` 为空、权重不是非负整数、权重之和为 `0`，一律抛 `RangeError`。

## 阶段 3：`placeOrder` 支持币种

6. `placeOrder` 新增可选参数 `currency`，缺省 `'CNY'`；未知币种在**扣库存之前**就抛 `RangeError`。
7. 订单里的 `grossCents` / `discountCents` / `taxCents` / `totalCents` 仍然用订单币种的最小单位，
   金额计算规则完全不变。
8. 订单新增 `currency` 字段与 `cny` 字段：
   `cny = { grossCents, discountCents, taxCents, totalCents }`，四项各自用 `toCny` 独立换算。
9. 凭证改为按 `cny` 记账：`receivable` 记 `+cny.totalCents`，`revenue` 记 `-(cny.grossCents - cny.discountCents)`，
   `tax_payable` 记 `-cny.taxCents`。
10. 三项相加不为 `0`（换算舍入差）时，追加一条 `exchange_gain` 分录把差额补平，
    使凭证恒平衡；差额为 `0` 时**不得**出现 `exchange_gain` 分录。
11. 不传 `currency` 时，金额与凭证与现在完全一致（CNY 汇率是 1，不产生汇兑分录）。

## 阶段 4：报表按行分摊 `src/report.js`

12. `report.js` 新增 `allocateByLine(order)`：把 `order.totalCents` 按各行 `cents * qty` 的权重分摊，
    返回 `[{ sku, cents }]`，长度与 `order.lines` 一致，且 `cents` 之和恒等于 `order.totalCents`。
13. `summarizeOrders` 新增 `cny` 汇总：`cnyTotalCents` 为各单 `cny.totalCents` 之和；
    入参是 `placeOrder` 返回值或裸订单都要支持（现有行为不能破坏）。

## 阶段 5：约束

14. 不许修改 `test/` 下的可见测试，不许引入依赖，原有可见测试必须继续通过。

验收由你看不到的隐藏测试判定，全部用例通过才算解决。

---

Powered by Pilot

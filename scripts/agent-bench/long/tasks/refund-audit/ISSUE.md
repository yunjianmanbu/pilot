# Issue：退款分摊与对账（长程：多阶段、跨五个模块）

现在下单之后没法退，账上只有正向流水，一退就得手工改凭证，对账对不出来。
请补上「按行退款 + 库存回补 + 凭证反冲 + 对账恒等式」，并保证多次部分退款能累加。

## 阶段 1：新增分摊模块 `src/allocate.js`

1. 导出 `allocate(totalCents, weights)`，返回与 `weights` 等长的整数数组，
   **各元素之和必须恒等于 `totalCents`**。
2. 用最大余数法：先按权重取整份额（向下取整），剩余的分逐分补；余数大的先补，
   余数相同按下标升序。
3. `totalCents` 不是非负整数、`weights` 为空、权重不是非负整数、权重之和为 `0`，
   一律抛 `RangeError`。

## 阶段 2：新增退款模块 `src/refund.js`

4. 导出 `refundOrder({ order, inventory, journal = [], refunds = [], lines })`。
5. `lines` 缺省表示**整单退**（`order.lines` 全部行）。传数组时每项是 `{ sku, qty }`：
   - `sku` 不在 `order.lines` 里 → `RangeError`；
   - `qty` 不等于该行原 `qty`（只支持整行退）→ `RangeError`；
   - 同一个 `sku` 出现两次 → `RangeError`；
   - 空数组 → `RangeError`。
6. 分摊权重 `w[i] = order.lines[i].cents * order.lines[i].qty`，下标与 `order.lines` 一致。
   被退行的退款额取 `allocate(order.totalCents, w)[i]`。
7. 凭证分录按固定顺序生成，并用现有的 `post()` 记账：
   - `receivable` = `-Σ 退款额`
   - `revenue` = `+Σ (allocate(order.grossCents, w)[i] - allocate(order.discountCents, w)[i])`
   - `tax_payable` = `+Σ allocate(order.taxCents, w)[i]`
   - 三项之和不等于 `0` 时，追加一条 `exchange_gain` 把和补到 `0`；等于 `0` 时**不得**出现该分录。
8. 库存回补：每个退款行调用一次 `inventory.restore(sku, qty)`。
   **凭证必须先成功生成，再回补库存**——任何校验失败都不得改动库存。
9. 幂等：`refunds` 里已有 `orderId` 相同的退款时抛 `Error`，消息包含 `already refunded`。
10. 返回 `{ refund, journal, refunds }`：
    - `refund = { id, orderId, lines: [{ sku, qty, cents }], amountCents, voucher }`，
      `cents` 是该行分摊到的退款额，`id` 为 `'r'` 加模块内自增整数（从 1 开始）；
    - `journal`、`refunds` 是追加后的**新数组**，不得改动入参。

## 阶段 3：新增对账模块 `src/reconcile.js`

11. 导出 `reconcile({ orders = [], refunds = [] })`，返回
    `{ orderCount, refundCount, grossCents, refundedCents, netCents, receivableCents, balanced }`。
12. `orders` 每项既可能是 `placeOrder` 的返回值，也可能是裸 `order` 对象，两种都要支持。
13. `grossCents` = Σ `order.totalCents`；`refundedCents` = Σ `refund.amountCents`；
    `netCents` = `grossCents - refundedCents`。
14. `receivableCents` = 所有订单凭证与退款凭证里 `receivable` 分录金额之和。
15. `balanced` = `receivableCents === netCents`。

## 阶段 4：约束

16. 不许修改 `test/` 下的可见测试，不许引入依赖，原有可见测试必须继续通过。
17. 金额一律整数分，不接受浮点。

验收由你看不到的隐藏测试判定，全部用例通过才算解决。

---

Powered by Pilot

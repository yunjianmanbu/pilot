# Issue：两阶段库存与分批发货（长程：六个阶段、跨五个模块）

现在下单就直接扣库存，客户取消就白扣，仓库也没法边打包边发。请补上
「预留 → 确认发货 → 释放」三段式，让**未确认的预留不影响物理库存**、**确认发货才扣库**，
并保证部分发货后剩余预留仍可继续发、重复确认不会二次扣库。

## 阶段 1：新增 `src/reserve.js`

1. 导出 `createReserveBook()`，返回内存预留账，接口固定：
   - `list()` 返回预留数组的**拷贝**（每项 `{ id, orderId, lines: [{ sku, qty }], qty }`，按下标顺序）；
   - `of(orderId)` 返回该订单的全部预留（`id` 升序）；
   - `add(reservation)` 记录一条，`id` 由调用方给；
   - `remove(reservationId)` 删除一条并返回它的**拷贝**（`{ id, orderId, lines, qty }`），
     不存在时抛 `RangeError`；
   - `reservedQty(sku)` 返回该 sku 在所有预留里的数量合计；
   - `reservedQtyOf(orderId, sku)` 返回该订单在该 sku 上的预留合计。
2. 导出 `reserveStock({ inventory, book, order, lines, at })`：
   - `order` 必须有非空字符串 `id` 与非空 `lines` 数组，否则 `RangeError`；
   - `lines` 缺省表示整单预留（`order.lines`），传数组时每项 `{ sku, qty }`；
   - `sku` 不在 `order.lines` 里、`qty` 不是正整数、同一 `sku` 重复出现、`lines` 为空数组，一律 `RangeError`；
   - 该 sku 的可预留量 = `inventory.level(sku) - book.reservedQty(sku)`；申请量超过可预留量抛
     `Error`，消息包含 `insufficient stock`。**任意一行不足时整单不记录任何预留**；
   - 同一订单对同一 `sku` 已预留过、且本次申请的数量加总超过该行订购量时抛 `Error`，消息包含
     `over reserved`；
   - 成功时在账里记一条，`id = 'rsv' + 模块内自增整数（从 1 开始）`，`qty` 为各行 `qty` 之和，
     返回 `{ reservation, book }`。`book` 是同一个账对象（不可变语义由 `list()` 的拷贝保证）。

## 阶段 2：新增 `src/fulfill.js`

3. 导出 `confirmShipment({ inventory, book, order, shipments = [], lines, at })`：
   - `lines` 缺省表示把该订单**全部剩余预留**一次发完；传数组时每项 `{ sku, qty }`，
     可只发一部分。
   - 每条要发的行必须：`sku` 属于该订单、`qty` 不超过 `book.reservedQtyOf(order.id, sku)`、
     `qty` 为正整数、同 `sku` 不重复，否则 `RangeError`。
   - 校验通过后**先**对每行调用 `inventory.take(sku, qty)`，**再**从账里按 `sku` 精确扣减对应数量：
     一条预留若被扣到 `0`，该行从预留里移除；整条预留没有剩余行时，该预留从账里删除。
     扣减后的预留 `qty` 必须等于其剩余行 `qty` 之和。
   - 用 `src/shipment.js` 的 `makeShipment({ order, lines, at })` 生成发货单，
     发出行取本次实际发货的 `{ sku, qty }`。
   - 返回 `{ shipment, shipments, book }`，`shipments` 是追加后的**新数组**，入参不得改动。
4. **原子性**：任一校验失败或库存不足时，`inventory` 与账都不得发生变化——
   `inventory.levels()` 与原预留数量必须完全一致。
5. 重复确认同一 `sku` 超过剩余预留量时，抛 `RangeError`；已全部发完的订单再发同一行同样抛 `RangeError`。

## 阶段 3：新增 `src/release.js`

6. 导出 `releaseStock({ book, orderId, sku })`：
   - `sku` 缺省表示释放该订单的全部预留，返回 `{ released, book }`，
     `released = { orderId, lines: [{ sku, qty }], qty }`（按 `sku` 升序）；
   - 传 `sku` 时只释放该 sku，`released.lines` 长度为 1；
   - 该订单（或该 sku）没有预留时抛 `RangeError`；
   - 释放**只改预留账，不碰物理库存**：调用前后 `inventory.levels()` 不变。
7. 导出 `summarizeReserves(book)`，返回
   `{ orderCount, reservationCount, qty, byOrder }`：`byOrder` 的键是 `orderId`（升序），
   值是 `{ reservationCount, qty }`；`orderCount` 是不同订单数。

## 阶段 4：新增 `src/reserveplan.js`

8. 导出 `planReservation({ inventory, book, order })`：不写账，只算出整单能否预留，
   返回 `{ ok, lines, shortages }`（`lines` 为 `[{ sku, qty }]`，`shortages` 为
   `[{ sku, want, available }]`，按 `sku` 升序）。任一 sku 不足时 `ok === false`。
9. 导出 `applyPlan({ inventory, book, plan, order, at })`：`plan.ok === false` 时抛
   `Error`，消息包含 `insufficient stock`；否则按 `plan.lines` 记账并返回与
   `reserveStock` 相同结构（库存与预留账的判定与阶段 1 完全一致）。

## 阶段 5：约束

10. 不许修改 `test/` 下的可见测试，不许引入依赖，原有可见测试必须继续通过。
11. 数量一律非负整数件；预留与发货都不接受浮点，也不允许出现负库存。
12. 任何函数都不得改动传入的数组（`lines`、`shipments`）或调用方持有的预留数组拷贝。

验收由你看不到的隐藏测试判定，全部用例通过才算解决。

---

Powered by Pilot

# Issue：把下单流程改成可重放的事件日志（长程：多阶段）

现在订单只留最终结果，出了对账差异无法回溯。请把下单改成「事件追加 + 重放重建」，
并保证重放结果与直算结果逐字段一致。

## 阶段 1：产出事件

1. `placeOrder` 新增可选参数 `eventLog`（事件数组）。不传表示「不记录事件」，
   传空数组表示「记录，且历史为空」，这两种情况必须能区分。
2. 返回值新增 `events` 字段：传了 `eventLog`（含空数组）时是「历史 + 本次」的完整日志数组；
   没传时是 `[]`。
3. 本次追加的事件依次是：
   - 每个订单行一个 `stock.taken`，payload 为 `{ orderId, sku, qty }`；
   - 一个 `order.placed`，payload 为 `{ order }`，`order` 是本次下单返回的订单对象；
   - 一个 `entry.posted`，payload 为 `{ orderId, voucher }`。
4. 事件一律用现有的 `makeEvent(type, payload)` 生成，类型用 `EVENT_TYPES` 里已有的四种。

## 阶段 2：重放

5. 新增 `src/replay.js`，导出 `replay(events)`，返回 `{ orders, skipped }`。
6. `orders` 只由 `order.placed` 事件重建，按事件出现顺序给出；同一个 `order.id` 出现多次时只保留内容
   最后一次的那份，位置仍按它第一次出现的地方。
7. 下列事件一律跳过并计入 `skipped`（整数计数）：
   - 不是对象，或 `seq` 不是正整数；
   - `type` 不在 `EVENT_TYPES` 里；
   - `payload` 不是对象；
   - `order.placed` 的 `payload.order` 缺少非空字符串 `id`（空串 `''` 也算缺失），或 `lines` 不是数组，或
     `grossCents`/`discountCents`/`taxCents`/`totalCents` 不是整数。
8. 除 `order.placed` 以外的事件既不出现在 `orders` 里，也不计入 `skipped`。

## 阶段 3：恒等与纯净

9. 同一次 `placeOrder` 得到的 `order`，与 `replay(result.events).orders[0]` 深相等。
10. 重放结果不得与入参共享对象引用：改重放出来的订单，不能影响原 `order`。
11. `replay` 不读 catalog / inventory，也不改动 `events` 入参。

## 阶段 4：约束

12. 不传 `eventLog` 时，行为与现在完全一致（库存、凭证、金额都不变）。
13. 不许修改 `test/` 下的可见测试，不许引入依赖，原有可见测试必须继续通过。

验收由你看不到的隐藏测试判定，全部用例通过才算解决。

---

Powered by Pilot

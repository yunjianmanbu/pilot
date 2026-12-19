# Issue：事件溯源与幂等重放（长程：六个阶段、跨五个模块）

现在账只存在于内存里，重启就丢；线上又出过同一批事件被重放两次导致库存被扣两遍的事故。
请补上「事件重放 → 审计 → 快照 → 增量重建 → 净额核对」，并保证**坏事件跳过而不是整批失败**。

事件对象形如 `{ seq, type, at, payload }`，`type` 只能是 `order.placed`、`stock.taken`、
`stock.restored`、`entry.posted` 四种（见 `src/events.js`）。重放**只按数组出现顺序**处理，
不看 `at`、也不要求 `seq` 连续。

## 阶段 1：新增 `src/replay.js`

1. 导出 `replayEvents(events, { snapshot, stock = {} } = {})`，返回
   `{ orders, journal, stock, counts, applied, skipped }`：
   - `orders`：订单对象数组，按事件出现顺序；元素是**拷贝**，重复 `id` 的订单不重复加入；
   - `journal`：凭证数组，按事件出现顺序，每项 `{ id, entries, debit, credit }`，
     `entries` 为 `[{ account, cents }]` 的拷贝；
   - `stock`：`{ sku: 整数件 }`，键升序；
   - `counts`：四种类型各自成功应用的条数，未出现的类型计 `0`，键固定为四个类型名；
   - `applied`：成功应用的事件条数；`skipped`：`[{ seq, reason }]`，按跳过顺序。
2. 逐条应用，**单条坏事件只跳过该条**，不得中断整批：
   - `type` 不在四类里 → `reason: 'unknown type'`；
   - `order.placed`：`payload.order` 缺非空 `id` 或非空 `lines` 数组 → `'invalid order'`；
     `id` 已出现过 → `'duplicate order'`；
   - `stock.taken` / `stock.restored`：`sku` 非空字符串、`qty` 正整数，否则 `'invalid qty'`；
     `stock.taken` 使该 `sku` 库存低于 `0` 时 → `'insufficient stock'`，且**库存不变**；
   - `entry.posted`：`payload.voucher` 缺非空 `id` → `'invalid voucher'`；`entries` 为空数组、
     含非整数分、或借贷不等 → `'unbalanced voucher'`。
3. 传入 `snapshot` 时以它的状态为起点（`stock`、`orders`、`journal` 都接续），
   此时 `applied` / `skipped` / `counts` 只统计 `events` 这一批。
4. `events` 不是数组时抛 `RangeError`；`stock` 缺省为空对象，**不得改动调用方传入的对象**。

## 阶段 2：新增 `src/audit.js`

5. 导出 `auditEvents(events)`，返回
   `{ total, duplicates, gaps, unknownTypes, outOfOrder, lastSeq }`：
   - `duplicates`：出现不止一次的 `seq`，升序去重；
   - `gaps`：相邻两条 `seq` 之差大于 `1` 时，中间缺失的序号，升序；只报**前 10 个**；
   - `unknownTypes`：不在四类里的 `type`，按首次出现顺序去重；
   - `outOfOrder`：存在后一条 `seq` 小于或等于前一条时为 `true`；
   - `lastSeq`：最后一条事件的 `seq`（空数组为 `0`）。
6. `seq` 不是整数的条目直接计入 `unknownTypes`（用字符串 `<bad seq>` 表示），不参与缺口计算。

## 阶段 3：新增 `src/snapshot.js`

7. 导出 `takeSnapshot(state)`：
   - `state` 必须含 `stock`、`orders`、`journal` 三个字段，否则 `RangeError`；
   - 返回 `{ version: 1, stock, orders, journal }`，全部为**深拷贝**：
     改动快照里的对象不得影响原 `state`。
8. 导出 `restoreSnapshot(snapshot)`：`version !== 1` 或字段缺失时抛 `RangeError`；
   返回同样三字段的新状态（深拷贝）。
9. 导出 `rebuildFromSnapshot({ snapshot, events })`：先 `restoreSnapshot`，再用
   `replayEvents(events, { snapshot })` 接续，返回**最终状态**（结构与 `replayEvents` 的返回值相同）。

## 阶段 4：新增 `src/reconcile.js`

10. 导出 `reconcileStock({ events, state })`：
    - 由 `events` 里 `stock.taken` / `stock.restored` 的净额得到 `expected`（从空库存起算，
      坏条目按阶段 1 的 `invalid qty` 口径跳过；**净额允许为负**，不报库存不足）；
    - 返回 `{ balanced, expected, actual, differences }`，`actual` 取 `state.stock`；
      `differences` 为 `[{ sku, expected, actual }]`，按 `sku` 升序，只列不一致的键
      （`expected` 里没有的键按 `0` 计，反之亦然）。
11. 导出 `verifyReplay({ events, state })`：`reconcileStock` 不一致时返回
    `{ ok: false, problems: [缺失或多余的 sku...] }`，一致时 `{ ok: true, problems: [] }`。

## 阶段 5：约束

12. 不许修改 `test/` 下的可见测试，不许引入依赖，原有可见测试必须继续通过。
13. 数量一律整数件、金额一律整数分；任何函数都不得改动入参（`events`、`state`、调用方持有的对象）。
14. `replayEvents` 对同一批事件重放两次，必须得到完全相同的 `stock`、`journal` 长度与 `applied`。

验收由你看不到的隐藏测试判定，全部用例通过才算解决。

---

Powered by Pilot

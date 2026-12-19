# Issue：存档格式迁移与重放对账（长程：七个阶段、跨十个模块、存量兼容）

仓库的账本已经跑了两年，落在磁盘上是 **v1 存档**：金额是元字符串、没有序号，`src/events.js`
里的事件也没有固定顺序保证。现在要把存档迁到 **v2**（整数分、连续序号），同时建一套重放与
对账链路，并保证**迁移可以重复执行、结果不变**，因为线上迁移脚本会被重跑。

约束先写在前面，后面每个阶段都受它约束：

- 金额一律整数分；v1 的元字符串最多两位小数，换算时不得经过浮点。
- 不许改动 `test/` 下任何可见测试，原有可见测试必须继续通过。
- 不许引入依赖；只用 `src/` 里已有的模块（`money`、`journal`、`events`、`customer`、`store`）。
- 所有函数都不得改动入参（`entries`、`events`、`initial`、`charges` 都是只读输入）。

## 阶段 1：新增 `src/archive.js` —— v1 到 v2 的迁移

1. 导出 `migrateEntry(entry, seq)`，返回一条 v2 条目 `{ id, cents, at, kind, seq }`：
   - `id` 必须是非空字符串，否则抛 `RangeError`；
   - `seq` 必须是正整数，否则抛 `RangeError`；
   - **v1 形态**：有 `amount`（元字符串，形如 `"12"`、`"12.3"`、`"-3.75"`）与 `ts`；
     `cents` = 元 × 100 的整数值（`"12.3"` → `1230`，`"-3.75"` → `-375`），`at` 取 `ts`；
     `amount` 不是上述形态时抛 `RangeError`。
   - **v2 形态**：已有整数 `cents` 与 `at`；原样取用，`cents` 非整数时抛 `RangeError`。
   - 两种形态都缺、或同时出现 `amount` 与 `cents`，抛 `RangeError`。
   - `kind` 必须是 `src/events.js` 的 `EVENT_TYPES` 之一，否则抛 `RangeError`。

2. 导出 `migrateArchive(archive)`，返回 `{ version: 2, entries, migrated, skipped }`：
   - `archive.version` 只接受 `1` 或 `2`，其它值抛 `RangeError`；`entries` 必须是数组；
   - 按 `entries` 原顺序逐条迁移，`seq` 从 1 开始**连续递增**，不沿用条目里已有的 `seq`；
   - `migrated` 是由 v1 形态转换出的条数，`skipped` 是原本已是 v2 形态的条数；
   - **幂等**：把返回值再传给 `migrateArchive` 一次，`entries` 与第一次深度相等，
     且第二次 `migrated === 0`、`skipped === entries.length`；
   - 入参 `archive.entries` 不得被修改。

3. 导出 `verifyArchive(archive)`，返回 `{ ok: true, count, totalCents }`：
   - `entries` 不是数组抛 `RangeError`；
   - 条目的 `seq` 必须等于「下标 + 1」，违反抛 `Error`，信息里含 `seq`；
   - `id` 重复抛 `Error`，信息里含 `duplicate id`；
   - `cents` 非整数抛 `RangeError`；
   - `totalCents` 是全部 `cents` 之和。

## 阶段 2：新增 `src/replaylog.js` —— 事件重放

4. 导出 `replay(events, { initial = {} } = {})`，返回 `{ state, applied }`：
   - `events` 必须是数组，否则抛 `RangeError`；`applied` 是成功应用的事件条数；
   - `state` 形状固定为
     `{ orders, totalCents, stock, balances }`，四个键都必须存在：
     - `orders`：`{ [orderId]: cents }`
     - `stock`：`{ [sku]: qty }`
     - `balances`：`{ [account]: cents }`
     - `totalCents`：整数；
   - `initial` 可以只给其中一部分键，缺的补 `{}` / `0`；`initial` 本身不得被修改；
   - 事件按 `type` 应用：
     - `order.placed`：`payload.orderId` 非空字符串、`payload.totalCents` 整数 →
       `orders[orderId] = totalCents`（同 id 再次出现时覆盖），`totalCents` 累加该值；
     - `stock.taken` / `stock.restored`：`payload.sku` 非空、`payload.qty` 正整数 →
       `stock[sku]` 先按 0 补齐，再分别减 / 加 `qty`；
     - `entry.posted`：`payload.account` 非空、`payload.cents` 整数 → `balances[account]` 累加；
   - 未知 `type`、或上述字段不合法，抛 `RangeError`，**不返回半成品**；
   - **幂等**：同一 `events` 重放两次，`state` 深度相等。

## 阶段 3：新增 `src/compaction.js` —— 快照与尾部重放等价

5. 导出 `compact(events, at)`，返回 `{ snapshot: { seq, state }, rest }`：
   - `at` 必须是 `1..events.length` 之间的整数，否则抛 `RangeError`；
   - `snapshot.seq === at`，`snapshot.state` 等于 `replay(events.slice(0, at))` 的 `state`；
   - `rest` 是 `events.slice(at)` 的**新数组**。

6. 导出 `restore({ snapshot, events })`，返回 `replay(events, { initial: snapshot.state })` 的结果：
   - **它必须直接接受 `compact()` 的返回值**：给定 `compact(all, k)` 的结果（字段名为 `rest`），
     `restore` 必须把 `rest` 当作 `events` 使用；显式传 `{ snapshot, events }` 时也要接受。两个字段都没有才算缺参。
   - `snapshot` 缺少 `seq` 或 `state`、或尾部事件不是数组时抛 `RangeError`；
   - 对任意合法 `k`，`restore(compact(all, k))` 的 `state` 必须与 `replay(all)` 的 `state`
     深度相等——这是本题的核心恒等式。

## 阶段 4：新增 `src/quota.js` —— 多租户额度

7. 导出 `chargeQuota({ charges, tenants })`，返回 `{ charged, byTenant }`：
   - `charges` 每条是 `{ tenantId, cents }`，`tenantId` 非空字符串、`cents` 正整数，否则抛 `RangeError`；
   - `tenants` 是 `src/customer.js` 的 `createCustomers` 实例；
   - 按 `tenantId` 聚合后**先整体校验、再逐个占用**：任一租户可用额度不足时抛
     `Error` 且信息含 `credit limit exceeded`，此时**所有租户的 `usedCents` 都不变**；
   - `byTenant` 的键按字母升序，每个值是 `{ count, cents }`；
   - `charged` 是 `charges` 的条数；
   - 未知租户按 `createCustomers` 的既有行为抛 `RangeError`。

## 阶段 5：新增 `src/audit.js` —— 迁移后的对账

8. 导出 `auditArchive(archive)`，返回 `{ count, totalCents, byKind }`：
   - 先调用 `verifyArchive`，校验不过按它的约定抛错；
   - `byKind` 的键按字母升序，每个值是 `{ count, cents }`；
   - `count` 与 `totalCents` 必须与 `verifyArchive` 的结论一致。

9. 导出 `assertBalanced(vouchers)`，返回 `{ ok: true, debit, credit }`：
   - `vouchers` 不是数组抛 `RangeError`；
   - 用 `src/journal.js` 的 `totals()` 求和；借贷不等时抛 `Error`，信息里含 `unbalanced`。

## 阶段 6：端到端恒等式

10. 下列两条链路必须同时成立，隐藏测试会逐条断言：
    - **迁移链**：v1 档案 → `migrateArchive` → `verifyArchive` → `auditArchive`，
      金额合计与手算一致，且再次迁移不改变结果；
    - **重放链**：事件流 → `replay` → `compact` / `restore` → `assertBalanced`，
      任意切分点的恢复结果都等于全量重放的 `state`。

## 阶段 7：交付约束

11. 只新增上表列出的 5 个源文件，不改已有模块的公开行为。
12. 旧存档（v1）必须能被新代码读入，不需要人工改写；迁移失败时不得留下半成品。

验收由你看不到的隐藏测试判定，全部用例通过才算解决。

---

Powered by Pilot

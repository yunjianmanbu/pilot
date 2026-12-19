# Issue：老存档迁移丢明细，金额单位还停在元

src/archive.js 的 migrateArchive 现在只是给 JSON 盖上 version: 3 就返回，历史存档的逐行明细
（v2 的 price 是元）没有换算成最小单位，v1 压根没有 lines 字段，下游按 v3 读取时全部读到 undefined。

存档版本口径：

- v1：只有 subtotalCents / totalCents，没有 version 字段，也没有 lines。
- v2：有 version: 2 与 lines，但每行是 { sku, qty, price }，price 单位是元。
- v3：每行是 { sku, qty, priceCents, amountCents }，两者单位都是分。

要求：

1. version 缺省按 1 处理；v3 输入原样迁移（内容不变）。
2. v1 迁移到 v3 时补出 lines: []。
3. v2 迁移到 v3 时每行换算为 { sku, qty, priceCents: toCents(price), amountCents: priceCents * qty }，
   结果行里不得残留 price 字段。换算必须复用 src/money.js 的 toCents。
4. 迁移必须幂等：对迁移结果再迁移一次，深度相等。
5. version 不是 1/2/3（例如 0、4）必须抛 RangeError。
6. 存档里的其他字段必须原样保留。
7. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由隐藏测试判定。

---

Powered by Pilot

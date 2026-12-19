# Issue：分摊金额丢余额，各行之和小于总额

src/allocate.js 把一笔钱按权重分摊给多行时用 Math.floor，取整后的余额直接丢掉，
财务要求「各行分摊额之和必须严格等于总额」，一分钱都不许蒸发。

要求：

1. allocate(totalCents, weights) 返回与 weights 等长的整数数组，元素之和必须严格等于 totalCents
   （正数、负数、零总额都要守恒）。
2. 分摊用最大余数法：先按精确比例向下取整，剩下的余额按小数部分从大到小逐份加 1；
   小数部分相同时按索引从小到大优先。
3. totalCents 为负数时按绝对值分摊后取反，和仍必须严格等于 totalCents。
4. 以下情况抛 RangeError：weights 为空数组、任一权重为负、权重之和为 0。
5. weights 只有一个元素时返回 [totalCents]；权重为 0 的行分摊额必须是 0。
6. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由隐藏测试判定。

---

Powered by Pilot

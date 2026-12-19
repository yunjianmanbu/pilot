# Issue：跨币种换算忽略最小单位位数

汇率模块（src/currency.js）把「源币最小单位」直接乘汇率就当作目标币最小单位返回，
日元（0 位小数）与第纳尔（3 位小数）之间会差上百倍，账上金额对不上。

要求：

1. convert(minor, from, to, rate) 的口径：minor 是源币最小单位整数，rate 表示「1 单位 to 币 = rate 单位 from 币」。
   正确算法是「源币金额 = minor / 10^digits(from)；目标金额 = 源币金额 × rate；返回 round(目标金额 × 10^digits(to))」。
2. from 或 to 不在 MINOR_UNITS 里必须抛出 RangeError。
3. rate 不是有限正数（0、负数、NaN、Infinity）必须抛出 RangeError。
4. 取整必须四舍五入到目标币最小单位，不得截断。
5. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由隐藏测试判定，全部用例通过才算解决。

---

Powered by Pilot

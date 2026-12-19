# Issue：税额按合计计算，逐行税额之和与总额对不上

结算模块（src/tax.js）目前先把各行金额加总，再乘税率，只取整一次。财务对账要求税额必须逐行计算：
每行「金额 × 税率」四舍五入到分（半分进位），再把各行税额相加，这样发票上的逐行税额之和与总税额始终一致。

要求：
1. computeTax(lines, region) 必须逐行计算并取整后求和。lines 的每一项形状为 { amountCents, qty }。
2. region 不在 REGIONS 里（例如 'mars'）必须抛出 RangeError，且 Error 的 name 必须是 'RangeError'。
3. region 缺省时按 'none' 处理，税额为 0。
4. 空数组返回 0。
5. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由你看不到的隐藏测试判定，全部用例通过才算解决。

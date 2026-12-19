# Issue：需要支持「不含税」结算模式

采购单在录入阶段不显示税额，需要 buildInvoice 支持 includeTax 选项（src/invoice.js）：

1. options.includeTax 缺省为 true，行为与现在完全一致（含税、税额计入总额）。
2. includeTax 为 false 时：taxCents 为 0，totalCents 不含税；阶梯折扣与优惠券的效果照旧。
3. 其他字段和计算规则不变。
4. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由隐藏测试判定，全部用例通过才算解决。

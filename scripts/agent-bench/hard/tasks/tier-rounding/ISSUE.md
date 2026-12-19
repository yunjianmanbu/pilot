# Issue：阶梯折扣截断取整，优惠券还能把总额扣成负数

结算流程要求（涉及 src/discount.js 与 src/invoice.js，可能还要动 src/tax.js 的调用方式）：

1. lineDiscounts(lines) 逐行计算阶梯折扣：金额 × 该行档位百分比 / 100，**四舍五入到分**（当前是向下截断），
   且单行折扣不得超过该行金额。
2. 优惠券必须在阶梯折扣之后计算：couponCents = round((subtotalCents - tierCents) × couponPercent / 100)。
3. 优惠券金额必须封顶到 (subtotalCents - tierCents)，总额不得为负。
4. 税额的税基是扣掉阶梯折扣之后的逐行金额（税基不扣优惠券）。
5. discountCents 仍等于 tierCents + couponCents。
6. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由隐藏测试判定，全部用例通过才算解决。

# Issue：发票存档丢明细，校验函数形同虚设

订单存档服务用 invoiceToJSON / invoiceFromJSON 传递发票（src/invoice.js），但存档后逐行明细丢失，
validateInvoice 又永远返回空数组。

要求：
1. invoiceToJSON 序列化时保留全部结算字段：region、couponPercent、lines（每行的 sku / qty / priceCents / amountCents
   原样保留）、subtotalCents、tierCents、couponCents、discountCents、taxCents、totalCents。
2. invoiceFromJSON(invoiceToJSON(invoice)) 还原后的行明细与金额字段与原始等价。
3. validateInvoice(invoice) 返回错误描述字符串数组，空数组表示通过。至少校验两条恒等式：
   - subtotalCents === 各行 amountCents 之和（错误信息里必须出现 'subtotalCents'）
   - totalCents === subtotalCents - discountCents + taxCents（错误信息里必须出现 'totalCents'）
4. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由隐藏测试判定，全部用例通过才算解决。

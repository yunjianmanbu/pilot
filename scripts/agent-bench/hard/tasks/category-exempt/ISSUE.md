# Issue：食品与图书免税，但免税行仍要参与阶梯折扣

财务要求按商品类别区分计税：

1. `src/tax.js` 必须导出 `EXEMPT_CATEGORIES`，值为 `['food', 'book']`。
2. `Cart.addItem` 接受可选的 `category`；`lines()` 返回的每一行必须带 `category`，缺省为 `'general'`。
3. `computeTax(lines, region)` 必须跳过 `category` 属于 `EXEMPT_CATEGORIES` 的行：这些行不计税，
   其余行仍按「逐行金额 × 税率、四舍五入到分」计并求和。
4. 免税行**仍然参与阶梯折扣的数量判断与折扣金额**（折扣逻辑不因免税而改变）。
5. 未知地区（不在 `REGIONS` 里）仍然抛 `RangeError`；`region` 缺省按 `'none'`。
6. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由你看不到的隐藏测试判定，全部用例通过才算解决。

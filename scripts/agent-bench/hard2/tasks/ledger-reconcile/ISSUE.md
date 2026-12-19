# Issue：对账永远报平，差额被写死成 0

src/ledger.js 的 reconcile 已经把每个账户的借贷余额算出来了，但 balanced 和 diffCents 是写死的
常量，所以哪怕是单边分录也报「账平」，财务拿不到真正的差额。

entries 每笔形如 { account, direction: 'debit' | 'credit', amountCents }。

要求：

1. debitTotal 是所有 direction === 'debit' 的金额之和，creditTotal 是 credit 之和（两者都为正数）。
2. balanced 必须由数据决定：debitTotal === creditTotal 时为 true，否则 false。
3. diffCents = debitTotal - creditTotal（不平为正，平为 0）。
4. totals[account] = 该账户借方合计 - 贷方合计（借余为正、贷余为负）。
5. 恒等式：Object.values(totals) 之和必须等于 diffCents。
6. 以下情况抛 RangeError：direction 不是 'debit' 或 'credit'；amountCents 不是正整数（0、负数、小数都不行）。
7. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由隐藏测试判定。

---

Powered by Pilot

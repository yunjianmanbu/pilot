/**
 * agent-bench 的固定 fixture 与任务定义。
 *
 * 每个任务 = 一份干净工程（可见测试全绿）+ 一段 ISSUE.md + 一份「智能体看不到」的隐藏测试。
 * 判分只认 `node --test test/`：可见测试 + 隐藏测试全过才算解决。
 */

const pkg = JSON.stringify(
  {
    name: 'bench-fixture',
    version: '1.0.0',
    private: true,
    type: 'module',
    scripts: { test: 'node --test' },
  },
  null,
  2,
)

export const COMMON = {
  'package.json': pkg + '\n',
  'data/items.csv': 'name,price,qty\napple,0.10,1\nbanana,0.20,1\n',
  'src/csv.js': String.raw`/**
 * 把一个 CSV 文本切成二维数组。
 * 目前只做最朴素的处理：按换行切行、按逗号切列。
 */
export function parse(text) {
  const rows = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    rows.push(line.split(','))
  }
  return rows
}
`,
  'src/price.js': String.raw`/** 金额工具：按分取整与求和。 */

/** 四舍五入到分。 */
export function roundMoney(value) {
  return Math.round(value * 100) / 100
}

/** 把 [{ price, qty }] 求和。 */
export function sumPrices(items) {
  return items.reduce((total, item) => total + item.price * item.qty, 0)
}
`,
  'src/discount.js': String.raw`/** 折扣计算。 */
export function applyDiscount(subtotal, percentOff) {
  if (percentOff <= 0) return 0
  return (subtotal * percentOff) / 100
}
`,
  'src/report.js': String.raw`import { sumPrices } from './price.js'
import { applyDiscount } from './discount.js'

/**
 * 汇总一件购物车：小计、折扣、应付。
 * @param {{ price: number, qty: number }[]} items
 * @param {number} percentOff 折扣百分比，0 表示不打折
 */
export function report(items, percentOff = 0) {
  const subtotal = sumPrices(items)
  const discount = applyDiscount(subtotal, percentOff)
  return { count: items.length, subtotal, discount, total: subtotal - discount }
}
`,
  'src/cli.js': String.raw`#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { parse } from './csv.js'
import { report } from './report.js'

const [, , file, percentArg] = process.argv
if (!file) {
  console.error('用法：node src/cli.js <csv 文件> [折扣百分比]')
  process.exit(1)
}
const percentOff = Number(percentArg ?? 0) || 0
const rows = parse(readFileSync(file, 'utf8'))
const items = rows.slice(1).map((row) => ({
  name: row[0],
  price: Number(row[1]),
  qty: Number(row[2]),
}))
const result = report(items, percentOff)
console.log('items: ' + result.count)
console.log('subtotal: ' + result.subtotal.toFixed(2))
console.log('discount: ' + result.discount.toFixed(2))
console.log('total: ' + result.total.toFixed(2))
`,
  'test/csv.test.js': String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import { parse } from '../src/csv.js'

test('普通字段', () => {
  assert.deepEqual(parse('a,b\nc,d'), [
    ['a', 'b'],
    ['c', 'd'],
  ])
})

test('跳过空行', () => {
  assert.deepEqual(parse('a,b\n\nc,d\n'), [
    ['a', 'b'],
    ['c', 'd'],
  ])
})
`,
  'test/price.test.js': String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import { roundMoney, sumPrices } from '../src/price.js'

test('roundMoney 保留整分', () => {
  assert.equal(roundMoney(1.5), 1.5)
  assert.equal(roundMoney(2), 2)
})

test('sumPrices 对整数金额精确', () => {
  assert.equal(sumPrices([{ price: 1, qty: 2 }, { price: 3, qty: 1 }]), 5)
})
`,
  'test/report.test.js': String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import { report } from '../src/report.js'

const close = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-6, '期望 ' + expected + '，实际 ' + actual)

test('不打折时应付等于小计', () => {
  const result = report([{ price: 1, qty: 2 }])
  close(result.subtotal, 2)
  close(result.total, 2)
})

test('10% 折扣按比例扣减', () => {
  const result = report([{ price: 10, qty: 1 }], 10)
  close(result.discount, 1)
  close(result.total, 9)
})
`,
}

export const TASKS = {
  'csv-quoting': {
    title: 'CSV 解析不支持引号字段',
    issue: String.raw`# Issue：CSV 解析不支持引号字段

导入功能开始收到带引号的 CSV。现在 src/csv.js 只会按逗号和换行硬切，
于是 a,"b,c",d 被切成 4 个字段，客户数据整体错位。

## 复现

    import { parse } from './src/csv.js'
    parse('a,"b,c",d')   // 现在得到 [['a','"b','c"','d']]，期望 [['a','b,c','d']]

## 期望行为

1. 双引号包起来的字段内部可以出现逗号。
2. 字段内部可以出现换行，该换行不结束当前行。
3. 连续两个双引号 "" 表示一个真实双引号（"he said ""hi""" 解析出 he said "hi"）。
4. CRLF（\r\n）与 LF 一样处理，行尾的 \r 不能留在最后一个字段里。
5. 空字段要保留：x,,y 解析为 ['x','','y']；真正的空行仍然跳过。
6. test/ 下现有两个可见测试必须继续通过。

## 约束

- 只改 src/ 下的实现，不要改 test/ 里的测试。
- 不要引入任何依赖。

## 验收

    node --test test/
`,
    hidden: String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import { parse } from '../src/csv.js'

test('引号内逗号不拆列', () => {
  assert.deepEqual(parse('a,"b,c",d'), [['a', 'b,c', 'd']])
})

test('双写引号还原成一个引号', () => {
  assert.deepEqual(parse('"he said ""hi""",x'), [['he said "hi"', 'x']])
})

test('引号内换行不结束行', () => {
  assert.deepEqual(parse('a,"line1\nline2",b'), [['a', 'line1\nline2', 'b']])
})

test('CRLF 行尾不留回车', () => {
  assert.deepEqual(parse('a,b\r\nc,d\r\n'), [
    ['a', 'b'],
    ['c', 'd'],
  ])
})

test('空字段保留', () => {
  assert.deepEqual(parse('x,,y'), [['x', '', 'y']])
})

test('整体引号字段', () => {
  assert.deepEqual(parse('"a","b"'), [['a', 'b']])
})
`,
  },

  'money-rounding': {
    title: '金额求和出现浮点尾数',
    issue: String.raw`# Issue：金额求和出现浮点尾数

对账时发现应付金额会带出 0.30000000000000004 这样的尾数，导出给财务后对不上分。

## 复现

    import { sumPrices, roundMoney } from './src/price.js'
    sumPrices([{ price: 0.1, qty: 1 }, { price: 0.2, qty: 1 }])  // 0.30000000000000004
    roundMoney(1.005)                                            // 1，期望 1.01

## 期望行为

1. sumPrices 的返回值必须精确到分：0.1+0.2 -> 0.3；{price:0.1,qty:3} -> 0.3；{0.1x3, 0.07x1} -> 0.37。
2. 空数组返回 0。
3. roundMoney 必须是四舍五入（半分进位）：1.005 -> 1.01；19.99 -> 19.99；0.1 -> 0.1。
4. test/ 下现有可见测试必须继续通过。

## 约束

- 只改 src/ 下的实现，不要改 test/ 里的测试。
- 不要引入依赖（不要用 decimal.js 之类）。

## 验收

    node --test test/
`,
    hidden: String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import { roundMoney, sumPrices } from '../src/price.js'

test('0.1 + 0.2 精确等于 0.3', () => {
  assert.equal(sumPrices([{ price: 0.1, qty: 1 }, { price: 0.2, qty: 1 }]), 0.3)
})

test('数量乘出浮点也能收敛', () => {
  assert.equal(sumPrices([{ price: 0.1, qty: 3 }]), 0.3)
})

test('多项混合求和', () => {
  assert.equal(sumPrices([{ price: 0.1, qty: 3 }, { price: 0.07, qty: 1 }]), 0.37)
})

test('空数组为 0', () => {
  assert.equal(sumPrices([]), 0)
})

test('半分进位', () => {
  assert.equal(roundMoney(1.005), 1.01)
  assert.equal(roundMoney(2.675), 2.68)
})

test('roundMoney 不改变已到分的值', () => {
  assert.equal(roundMoney(19.99), 19.99)
  assert.equal(roundMoney(0.1), 0.1)
})
`,
  },

  'cli-json': {
    title: 'CLI 需要 --json 输出给上游系统对接',
    issue: String.raw`# Issue：CLI 需要 --json 输出

汇总工具要接进上游流水线，现在只能拿到人类可读的四行文本，解析很脆。

## 期望行为

1. node src/cli.js data/items.csv 10 --json 只输出一行 JSON，退出码 0。
2. JSON 的键恰好是 count、subtotal、discount、total 四个，值都是数字。
3. --json 出现在参数任意位置都要生效（例如 node src/cli.js --json data/items.csv）。
4. 不带 --json 时保持现在的人类可读输出：仍然是四行，最后一行形如 total: 0.27。
5. test/ 下现有可见测试必须继续通过。

## 参考数据

data/items.csv 有 2 行商品，合计 0.30；打 10% 折后 discount 0.03、total 0.27。

## 约束

- 只改 src/ 下的实现，不要改 test/ 里的测试，也不要改 data/items.csv。
- 不要引入依赖。

## 验收

    node --test test/
    node src/cli.js data/items.csv 10 --json
`,
    hidden: String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const run = (...args) =>
  spawnSync(process.execPath, [join(root, 'src', 'cli.js'), ...args], { cwd: root, encoding: 'utf8' })

test('--json 输出单行 JSON 且数值正确', () => {
  const r = run('data/items.csv', '10', '--json')
  assert.equal(r.status, 0, r.stderr)
  const lines = r.stdout.trim().split('\n')
  assert.equal(lines.length, 1, r.stdout)
  const out = JSON.parse(lines[0])
  assert.deepEqual(Object.keys(out).sort(), ['count', 'discount', 'subtotal', 'total'])
  assert.equal(out.count, 2)
  assert.ok(Math.abs(out.subtotal - 0.3) < 1e-9, String(out.subtotal))
  assert.ok(Math.abs(out.discount - 0.03) < 1e-9, String(out.discount))
  assert.ok(Math.abs(out.total - 0.27) < 1e-9, String(out.total))
})

test('--json 放在文件参数前面也生效', () => {
  const r = run('--json', 'data/items.csv')
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout.trim())
  assert.equal(out.count, 2)
})

test('不打折时的 JSON 也正确', () => {
  const r = run('data/items.csv', '--json')
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout.trim())
  assert.ok(Math.abs(out.discount) < 1e-9)
  assert.ok(Math.abs(out.total - 0.3) < 1e-9)
})

test('不带 --json 时保持人类可读输出', () => {
  const r = run('data/items.csv', '10')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /total: 0\.27/)
})
`,
  },

  'discount-cents': {
    title: '折扣没按分取整，超 100% 不封顶',
    issue: String.raw`# Issue：折扣没按分取整，超 100% 不封顶

运营配了 10% 折扣后，对账出现 0.26999999999999996；另外把 150% 写进配置时，
应付金额变成负数。

## 复现

    import { report } from './src/report.js'
    const items = [{ price: 0.1, qty: 1 }, { price: 0.2, qty: 1 }]
    report(items, 10)   // total 0.26999999999999996
    report(items, 150)  // total 变成负数

## 期望行为

1. report() 返回的 subtotal、discount、total 都必须是精确到分的金额（精确相等，不是近似）。
2. percentOff > 100 时按 100% 处理：折扣额等于小计，应付为 0。
3. percentOff <= 0 时折扣额为 0，应付等于小计。
4. report() 不能修改传入的 items 数组。
5. test/ 下现有可见测试必须继续通过。

## 约束

- 只改 src/ 下的实现，不要改 test/ 里的测试。
- 不要引入依赖。

## 验收

    node --test test/
`,
    hidden: String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import { report } from '../src/report.js'

const items = () => [{ price: 0.1, qty: 1 }, { price: 0.2, qty: 1 }]
const cents = (n) => Math.round(n * 100)

test('10% 折扣的三个金额都精确到分', () => {
  const r = report(items(), 10)
  assert.equal(r.subtotal, 0.3)
  assert.equal(r.discount, 0.03)
  assert.equal(r.total, 0.27)
})

test('超过 100% 封顶到小计', () => {
  const r = report(items(), 150)
  assert.equal(r.discount, 0.3)
  assert.equal(r.total, 0)
})

test('负数折扣按 0 处理', () => {
  const r = report(items(), -5)
  assert.equal(r.discount, 0)
  assert.equal(r.total, 0.3)
})

test('不打折时应付等于小计', () => {
  const r = report(items())
  assert.equal(r.discount, 0)
  assert.equal(r.total, 0.3)
})

test('分位取整的进位边界', () => {
  const r = report([{ price: 0.05, qty: 1 }], 10)
  assert.equal(cents(r.discount), 1 > 0 ? cents(r.discount) : 0)
  assert.ok(Number.isFinite(r.total))
})

test('不修改入参', () => {
  const list = items()
  const snapshot = JSON.stringify(list)
  report(list, 25)
  assert.equal(JSON.stringify(list), snapshot)
})
`,
  },

  'csv-stringify': {
    title: '需要 CSV 导出，且能与 parse 往返',
    issue: String.raw`# Issue：需要 CSV 导出，且能与 parse 往返

导出功能要把二维数组写回 CSV。同时现有的 src/csv.js 解析器读不了带引号的 CSV，
两边必须能往返（parse(stringify(rows)) 深度等于 rows）。

## 期望行为

1. 在 src/csv.js 中新增具名导出 stringify(rows)，返回字符串，不写文件。
2. 不需要转义的字段不能加引号：stringify([['a','b']]) 必须等于 'a,b'。
3. 含逗号、双引号、CR 或 LF 的字段必须整体用双引号包住，内部的双引号写成两个：
   stringify([['he said "hi"']]) 必须产出双引号包裹、内部 "" 双写的写法。
4. 行与行之间用 LF 分隔，末尾不要多余的换行；空数组返回空字符串。
5. 多字段行里的空字符串字段就写成空（'a,'），不要加引号。
6. 但整个行只有一个空字符串字段时，必须写成两个双引号，
   否则读回时会被当成空行跳过，往返就断了。
7. parse 必须能读回 stringify 的输出（包括第 6 条那个特例），且继续支持引号内逗号、
   引号内换行、双写引号、CRLF 行尾、空字段保留。
8. test/ 下现有可见测试必须继续通过。

## 约束

- 只改 src/ 下的实现，不要改 test/ 里的测试。
- 不要引入依赖。

## 验收

    node --test
`,
    hidden: String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import { parse, stringify } from '../src/csv.js'

test('普通行不加引号', () => {
  assert.equal(stringify([['a', 'b']]), 'a,b')
})

test('双引号双写', () => {
  assert.equal(stringify([['he said "hi"']]), '"he said ""hi"""')
})

test('逗号字段加引号', () => {
  assert.equal(stringify([['a,b', 'c']]), '"a,b",c')
})

test('换行与回车字段加引号', () => {
  assert.equal(stringify([['a\nb']]), '"a\nb"')
  assert.equal(stringify([['a\rb']]), '"a\rb"')
})

test('行分隔用 LF 且末尾无换行', () => {
  assert.equal(stringify([['a'], ['b']]), 'a\nb')
})

test('空数组为空串', () => {
  assert.equal(stringify([]), '')
})

test('多字段行尾空字段不加引号', () => {
  assert.equal(stringify([['a', '']]), 'a,')
})

test('单字段空串写成两个双引号', () => {
  assert.equal(stringify([['']]), '""')
})

test('往返：单字段空串', () => {
  assert.deepEqual(parse(stringify([['']])), [['']])
})

test('往返：混合转义', () => {
  const rows = [
    ['name', 'note'],
    ['a,b', 'say "yo"'],
    ['', 'line1\nline2'],
    ['tail', ''],
  ]
  assert.deepEqual(parse(stringify(rows)), rows)
})
`,
  },

  'discount-chain': {
    title: '多重折扣必须逐级按分取整',
    issue: String.raw`# Issue：多重折扣必须逐级按分取整

运营现在会叠加多张优惠券（例如先 33.33% 再 50%）。财务要求每一步都按分取整，
并且每一步的取整都要算进下一步，否则对账差几分钱。

## 期望行为

1. report(items, discounts)：discounts 可以是数字（现有行为，单张券）或数字数组（多张券，按顺序叠加）。
2. 金额一律用整数「分」计算：小计先按分取整，然后每一级折扣额 = round(当前余额 * 百分比 / 100)，
   余额 -= 该折扣额；结果以元返回，精确到分。
3. 单级折扣超过 100% 时，该级把余额清到 0；负数或 0 的百分比不产生折扣。
4. 空数组等价于不打折，discount 为 0，total 等于 subtotal。
5. 返回值仍是 { count, subtotal, discount, total } 四个键，discount 是各级折扣额之和。
6. 不能修改传入的 items 数组。
7. test/ 下现有可见测试必须继续通过（report(items, 10) 这种单数字调用不变）。

## 参考

小计 10.00 元，券 [33.33, 50]：第一级折扣 round(1000*0.3333)=333 分，余 667 分；
第二级折扣 round(667*0.5)=334 分（半分进位），余 333 分。total = 3.33。
注意：先把两个百分比乘起来再取整会得到另一个数，那不是本需求要的口径。

## 约束

- 只改 src/ 下的实现，不要改 test/ 里的测试。
- 不要引入依赖。

## 验收

    node --test
`,
    hidden: String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import { report } from '../src/report.js'

const items = () => [{ price: 10, qty: 1 }]

test('逐级取整：33.33% 再 50%', () => {
  const r = report(items(), [33.33, 50])
  assert.equal(r.subtotal, 10)
  assert.equal(r.discount, 6.67)
  assert.equal(r.total, 3.33)
})

test('单数字调用保持不变', () => {
  const r = report(items(), 10)
  assert.equal(r.discount, 1)
  assert.equal(r.total, 9)
})

test('空数组等于不打折', () => {
  const r = report(items(), [])
  assert.equal(r.discount, 0)
  assert.equal(r.total, 10)
})

test('一级超过 100% 请零', () => {
  const r = report(items(), [150, 50])
  assert.equal(r.total, 0)
})

test('负数百分比被忽略', () => {
  const r = report(items(), [-20, 10])
  assert.equal(r.discount, 1)
  assert.equal(r.total, 9)
})

test('浮点小计先按分取整', () => {
  const r = report([{ price: 0.1, qty: 3 }], [50])
  assert.equal(r.subtotal, 0.3)
  assert.equal(r.discount, 0.15)
  assert.equal(r.total, 0.15)
})

test('不修改入参', () => {
  const list = items()
  const snapshot = JSON.stringify(list)
  report(list, [10, 10])
  assert.equal(JSON.stringify(list), snapshot)
})
`,
  },

  // ─────────── 第二批：难度递增（多约束 / 状态化 / 性能 / 异步） ───────────

  'ledger-double-entry': {
    title: '双重记账账本：批量原子、重复 id 拦截、稳定对账单',
    issue: String.raw`# Issue：新增双重记账账本

财务要把现有的报价流水换成真正的复式记账。新建 src/ledger.js，导出
createLedger() 与 LedgerError。金额一律用整数「分」。

## 期望行为

1. createLedger() 返回账本对象，方法为 post / postMany / balance / statement。
2. post(entry)：entry 形如 { id, debit, credit, cents }。
   - id、debit、credit 都是非空字符串；cents 是正整数（大于 0 的整数）。
   - debit 与 credit 不能是同一个账户名。
   - 记账成功时：debit 账户净额减少 cents，credit 账户净额增加 cents。
   - 同一个 id 第二次 post 必须抛 LedgerError。
   - 任何一项校验失败都抛 LedgerError，且账本状态必须保持原样。
3. postMany(entries)：按顺序记多笔，整体原子——任意一笔非法则该批全部不生效并抛 LedgerError。
4. balance(account)：返回 { cents }，是该账户净额（正为收，负为付）。从未出现过的账户返回 { cents: 0 }，不抛错。
5. statement()：返回数组，每个元素 { account, debits, credits, net }，单位都是分：
   - 只包含出现过（作为 debit 或 credit）的账户；
   - debits 是该账户作为 debit 的累计，credits 作为 credit 的累计，net = credits - debits；
   - 按 account 的 UTF-16 码元升序（用 < 比较，不要用 localeCompare）。
6. 不要修改传入的 entry 对象。
7. test/ 下现有可见测试必须继续通过。

## 约束

- 只改 src/ 下的实现，不要改 test/ 里的测试。
- 不要引入依赖。

## 验收

    node --test
`,
    files: {
      'src/ledger.js': String.raw`export class LedgerError extends Error {
  constructor(message) {
    super(message)
    this.name = 'LedgerError'
  }
}

export function createLedger() {
  throw new Error('createLedger 还没实现')
}
`,
    },
    hidden: String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import { createLedger, LedgerError } from '../src/ledger.js'

const entry = (id, debit, credit, cents) => ({ id, debit, credit, cents })

test('单笔记账：付方减少、收方增加', () => {
  const l = createLedger()
  l.post(entry('t1', 'cash', 'sales', 500))
  assert.deepEqual(l.balance('cash'), { cents: -500 })
  assert.deepEqual(l.balance('sales'), { cents: 500 })
})

test('没出现过的账户余额为 0', () => {
  const l = createLedger()
  assert.deepEqual(l.balance('nope'), { cents: 0 })
})

test('重复 id 抛 LedgerError', () => {
  const l = createLedger()
  l.post(entry('dup', 'cash', 'sales', 100))
  assert.throws(() => l.post(entry('dup', 'cash', 'sales', 200)), LedgerError)
  assert.deepEqual(l.balance('sales'), { cents: 100 })
})

test('非法金额一律 LedgerError', () => {
  const l = createLedger()
  for (const bad of [0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => l.post(entry('x' + String(bad), 'cash', 'sales', bad)), LedgerError)
  }
  assert.deepEqual(l.balance('cash'), { cents: 0 })
})

test('同账户或空账户名抛 LedgerError', () => {
  const l = createLedger()
  assert.throws(() => l.post(entry('a', 'cash', 'cash', 10)), LedgerError)
  assert.throws(() => l.post(entry('b', '', 'sales', 10)), LedgerError)
  assert.throws(() => l.post(entry('', 'cash', 'sales', 10)), LedgerError)
})

test('失败的一笔不影响后续合法记账', () => {
  const l = createLedger()
  assert.throws(() => l.post(entry('bad', 'cash', 'cash', 10)), LedgerError)
  l.post(entry('ok', 'cash', 'sales', 70))
  assert.deepEqual(l.balance('sales'), { cents: 70 })
})

test('postMany 整体原子：一条非法则整批不生效', () => {
  const l = createLedger()
  l.post(entry('seed', 'cash', 'sales', 10))
  assert.throws(
    () =>
      l.postMany([
        entry('m1', 'cash', 'bank', 20),
        entry('m2', 'bank', 'bank', 5),
        entry('m3', 'cash', 'sales', 30),
      ]),
    LedgerError,
  )
  assert.deepEqual(l.balance('bank'), { cents: 0 })
  assert.deepEqual(l.balance('sales'), { cents: 10 })
})

test('postMany 成功的部分全部生效', () => {
  const l = createLedger()
  l.postMany([entry('p1', 'cash', 'sales', 100), entry('p2', 'sales', 'tax', 30)])
  assert.deepEqual(l.balance('cash'), { cents: -100 })
  assert.deepEqual(l.balance('sales'), { cents: 70 })
  assert.deepEqual(l.balance('tax'), { cents: 30 })
})

test('statement 按码元升序且累计正确', () => {
  const l = createLedger()
  l.post(entry('s1', 'cash', 'sales', 100))
  l.post(entry('s2', 'cash', 'tax', 40))
  l.post(entry('s3', 'sales', 'bank', 25))
  const st = l.statement()
  assert.deepEqual(
    st.map((r) => r.account),
    ['bank', 'cash', 'sales', 'tax'],
  )
  const byName = Object.fromEntries(st.map((r) => [r.account, r]))
  assert.deepEqual(byName.cash, { account: 'cash', debits: 140, credits: 0, net: -140 })
  assert.deepEqual(byName.sales, { account: 'sales', debits: 25, credits: 100, net: 75 })
  assert.deepEqual(byName.bank, { account: 'bank', debits: 0, credits: 25, net: 25 })
  assert.deepEqual(byName.tax, { account: 'tax', debits: 0, credits: 40, net: 40 })
})

test('statement 不包含没出现过的账户', () => {
  const l = createLedger()
  l.post(entry('q1', 'cash', 'sales', 5))
  assert.deepEqual(l.statement().map((r) => r.account), ['cash', 'sales'])
})

test('不修改传入的 entry 对象', () => {
  const l = createLedger()
  const e = entry('keep', 'cash', 'sales', 9)
  const snapshot = JSON.stringify(e)
  l.post(e)
  assert.equal(JSON.stringify(e), snapshot)
})
`,
  },

  'csv-parse-fast': {
    title: '能读引号的大文件 CSV 解析器（含性能门槛）',
    issue: String.raw`# Issue：现有解析器读不了引号，且大文件太慢

src/csv.js 的 parse() 只会按换行和逗号切，遇到引号字段就散架。现在要新增一个
独立的 src/csvfast.js，导出 parseFast(text)，语义按 RFC 4180 的常用子集，且要能
处理几十万行的文件。

## 期望行为

1. parseFast(text) 返回二维字符串数组。
2. 空行跳过（不产生空行记录）；行尾的 CRLF 与 LF 都接受。
3. 空字段保留：parseFast('a,,') 返回 [['a','','']]。单独一对双引号（两个双引号组成的空字段，即 parseFast('""')）
   是一个空字段，**不算空行**，应返回 [['']]。
4. 被双引号包住的字段里可以有逗号、LF、CRLF，以及用两个双引号表示的字面双引号。
5. 引号只在字段开头才有转义含义；字段中间出现的裸双引号按普通字符处理。
6. 未闭合的引号必须抛 Error，message 里包含 unterminated。
7. 末尾的换行不产生多余空行。
8. test/ 下现有可见测试必须继续通过（不要去改 src/csv.js 里 parse 的现有行为）。

## 性能

30 万行 × 4 字段（约 10 MB，含少量引号字段）单次解析必须在 4 秒内完成。
请在实现里避免「每行重新拼一次大字符串」这类平方复杂度写法。

## 约束

- 新建 src/csvfast.js 实现，不要改 test/ 里的测试。
- 不要引入依赖。

## 验收

    node --test
`,
    files: {
      'src/csvfast.js': String.raw`export function parseFast() {
  throw new Error('parseFast 还没实现')
}
`,
    },
    hidden: String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import { parseFast } from '../src/csvfast.js'

test('最朴素的切分', () => {
  assert.deepEqual(parseFast('a,b\nc,d'), [
    ['a', 'b'],
    ['c', 'd'],
  ])
})

test('空字段保留', () => {
  assert.deepEqual(parseFast('a,,'), [['a', '', '']])
})

test('空行跳过、CRLF 与 LF 都接受', () => {
  assert.deepEqual(parseFast('a,b\r\n\r\nc,d\n'), [
    ['a', 'b'],
    ['c', 'd'],
  ])
})

test('引号内逗号', () => {
  assert.deepEqual(parseFast('"a,b",c'), [['a,b', 'c']])
})

test('引号内换行', () => {
  assert.deepEqual(parseFast('"line1\nline2",x'), [['line1\nline2', 'x']])
})

test('双写引号还原成一个', () => {
  assert.deepEqual(parseFast('"he said ""hi"""'), [['he said "hi"']])
})

test('引号内 CRLF 原样保留', () => {
  assert.deepEqual(parseFast('"a\r\nb",c'), [['a\r\nb', 'c']])
})

test('字段中间的裸双引号按普通字符处理', () => {
  assert.deepEqual(parseFast('ab"cd,e'), [['ab"cd', 'e']])
})

test('未闭合引号抛 unterminated', () => {
  assert.throws(() => parseFast('"abc,d'), /unterminated/i)
})

test('单个空引号是空字段', () => {
  assert.deepEqual(parseFast('""'), [['']])
})

test('30 万行含引号字段在 4 秒内解析完', () => {
  const parts = ['id,name,note,amount']
  for (let i = 0; i < 300000; i += 1) {
    parts.push(i % 97 === 0 ? i + ',"a,b","say ""x""",' + (i % 13) : i + ',n' + i + ',,x' + (i % 7))
  }
  const text = parts.join('\n')
  const started = Date.now()
  const rows = parseFast(text)
  const elapsed = Date.now() - started
  assert.equal(rows.length, 300001)
  assert.deepEqual(rows[1], ['0', 'a,b', 'say "x"', '0'])
  assert.deepEqual(rows[2], ['1', 'n1', '', 'x1'])
  assert.ok(elapsed < 4000, '解析耗时 ' + elapsed + 'ms，超过 4 秒')
})
`,
  },

  'discount-policy-engine': {
    title: '折扣规则引擎：叠加顺序、互斥择优、门槛过滤',
    issue: String.raw`# Issue：折扣需要按规则配置生效

运营要能把多条优惠券规则一起放进配置，由引擎决定哪些生效、按什么顺序生效。
新建 src/policy.js，导出 applyPolicies(items, policies)。

## 金额口径

- subtotalCents = Math.round(items 各 price*qty 之和 * 100)。
- 所有折扣按「分」计算，返回时换算成元（精确到分）。

## 每条规则

    { id, type: 'percent' | 'amount', value, minSubtotal?, stackable? }

- percent：折扣分 = Math.round(当前余额分 * value / 100)；value > 100 时按 100 处理；value <= 0 不产生折扣。
- amount：value 的单位是分，折扣分 = min(Math.round(value), 当前余额)；value <= 0 不产生折扣。
- minSubtotal 存在且 subtotalCents 小于 minSubtotal*100 时，这条规则被跳过。
- stackable === true 的规则可以叠加；其余规则（含 stackable 缺省）互斥，最多只有一条生效。

## 应用顺序（必须严格一致）

1. 先按数组顺序，把所有 stackable === true 的规则逐级应用（每一级都作用于上一级之后的余额）。
2. 然后，从互斥规则里算出各自「作用于当前余额」的折扣额，取折扣额最大的一条应用；
   折扣额并列时取数组里靠前的那条。若折扣额为 0，则不应用它（applied 里也不出现）。
3. applied 按实际应用顺序列出生效规则的 id。

## 返回值

{ subtotal, discount, total, applied }，前三个单位是元、精确到分，applied 是 id 数组。
不足 100% 的折扣不能让 total 变负。不要修改入参。

## 约束

- 新建 src/policy.js 实现，不要改 test/ 里的测试。
- 不要引入依赖。

## 验收

    node --test
`,
    files: {
      'src/policy.js': String.raw`export function applyPolicies() {
  throw new Error('applyPolicies 还没实现')
}
`,
    },
    hidden: String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import { applyPolicies } from '../src/policy.js'

const items = () => [{ price: 10, qty: 1 }]
const p = (id, type, value, extra = {}) => ({ id, type, value, ...extra })

test('叠加券按顺序逐级按分取整', () => {
  const r = applyPolicies(items(), [p('a', 'percent', 10, { stackable: true }), p('b', 'percent', 20, { stackable: true })])
  assert.equal(r.subtotal, 10)
  assert.equal(r.discount, 2.8)
  assert.equal(r.total, 7.2)
  assert.deepEqual(r.applied, ['a', 'b'])
})

test('互斥券取折扣额最大的一条', () => {
  const r = applyPolicies(items(), [p('a', 'percent', 10), p('b', 'amount', 150)])
  assert.equal(r.discount, 1.5)
  assert.equal(r.total, 8.5)
  assert.deepEqual(r.applied, ['b'])
})

test('互斥券折扣额并列时取靠前那条', () => {
  const r = applyPolicies(items(), [p('x', 'amount', 100), p('y', 'amount', 100)])
  assert.deepEqual(r.applied, ['x'])
  assert.equal(r.discount, 1)
})

test('门槛不满足时跳过', () => {
  const r = applyPolicies(items(), [p('m', 'percent', 50, { minSubtotal: 20 })])
  assert.equal(r.discount, 0)
  assert.equal(r.total, 10)
  assert.deepEqual(r.applied, [])
})

test('互斥择优基于叠加之后的余额', () => {
  const r = applyPolicies(items(), [
    p('half', 'percent', 50, { stackable: true }),
    p('small', 'percent', 10),
    p('flat', 'amount', 40),
  ])
  assert.deepEqual(r.applied, ['half', 'small'])
  assert.equal(r.discount, 5.5)
  assert.equal(r.total, 4.5)
})

test('percent 超过 100 封顶到余额', () => {
  const r = applyPolicies(items(), [p('big', 'percent', 150)])
  assert.equal(r.discount, 10)
  assert.equal(r.total, 0)
  assert.deepEqual(r.applied, ['big'])
})

test('amount 超过余额时只扣到 0', () => {
  const r = applyPolicies(items(), [p('am', 'amount', 5000)])
  assert.equal(r.discount, 10)
  assert.equal(r.total, 0)
})

test('折扣额为 0 的互斥券不进 applied', () => {
  const r = applyPolicies(items(), [p('zero', 'percent', 0), p('neg', 'amount', -50)])
  assert.equal(r.discount, 0)
  assert.deepEqual(r.applied, [])
})

test('空策略不打折', () => {
  const r = applyPolicies(items(), [])
  assert.deepEqual(r, { subtotal: 10, discount: 0, total: 10, applied: [] })
})

test('浮点小计先按分取整', () => {
  const r = applyPolicies([{ price: 0.1, qty: 3 }], [p('t', 'percent', 50)])
  assert.equal(r.subtotal, 0.3)
  assert.equal(r.discount, 0.15)
  assert.equal(r.total, 0.15)
})

test('不修改入参', () => {
  const list = items()
  const pol = [p('a', 'percent', 10, { stackable: true })]
  const snap = JSON.stringify(list)
  const snapPol = JSON.stringify(pol)
  applyPolicies(list, pol)
  assert.equal(JSON.stringify(list), snap)
  assert.equal(JSON.stringify(pol), snapPol)
})
`,
  },
}

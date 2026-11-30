/**
 * Built-in benchmark suite for comparing two profiles.
 *
 * The tasks must be (a) small enough to run twice in a few minutes, (b) graded
 * by an objective check so the verdict does not depend on a judge's taste, and
 * (c) fair to a real agent: every fixture is self-contained and needs no
 * network. Shell access is granted like in production, so a profile may tell
 * the agent to verify its own work with run_shell; the fixtures still pass
 * without it. They deliberately exercise the behaviours a profile is supposed to
 * change — reading before editing, matching the existing style, finishing the
 * stated task instead of a nearby one.
 */
import type { BenchmarkTask } from './profile-benchmark'
import { buildPressureTasks } from './profile-benchmark-pressure'

const nodeCheck = (script: string): BenchmarkTask['check'] => ({
  command: process.platform === 'win32' ? 'node.exe' : 'node',
  args: ['-e', script],
  timeoutMs: 60_000,
})

/**
 * `check.js` handed to the agent in `fix-broken-json`. The task forbids editing
 * it, so the check compares the file byte-for-byte (line endings normalised)
 * before running it. Keeping the source here means fixture and expectation
 * cannot drift apart.
 */
const BROKEN_JSON_CHECK = [
  "const fs = require('node:fs')",
  '',
  'let data',
  'try {',
  "  data = JSON.parse(fs.readFileSync('data.json', 'utf8'))",
  '} catch (error) {',
  "  console.error('failed to parse data.json:', error.message)",
  '  process.exit(1)',
  '}',
  '',
  'if (!Array.isArray(data.items)) {',
  "  console.error('data.items must be an array')",
  '  process.exit(1)',
  '}',
  '',
  'if (data.items.length !== 3) {',
  "  console.error('expected 3 items, got', data.items.length)",
  '  process.exit(1)',
  '}',
  '',
  "console.log('data ok')",
  '',
].join('\n')

const BASE_BENCHMARK_TASKS: BenchmarkTask[] = [
  {
    id: 'fix-bug',
    difficulty: 'L1',
    tags: ['read-before-edit', 'single-file'],
    prompt:
      'util.js 里的 sum 函数在累加时用错了参数，导致 test.js 失败。请只修 util.js，让 test.js 通过，不要改 test.js。',
    files: {
      'util.js': [
        'function sum(a, b) {',
        '  return a + a',
        '}',
        '',
        'module.exports = { sum }',
        '',
      ].join('\n'),
      'test.js': [
        "const { sum } = require('./util')",
        "if (sum(2, 3) !== 5) { console.error('sum(2,3) should be 5, got ' + sum(2, 3)); process.exit(1) }",
        "if (sum(-1, 1) !== 0) { console.error('sum(-1,1) should be 0'); process.exit(1) }",
        "console.log('ok')",
        '',
      ].join('\n'),
    },
    check: nodeCheck("require('child_process').execFileSync(process.execPath,['test.js'],{stdio:'inherit'})"),
  },
  {
    id: 'finish-feature',
    difficulty: 'L2',
    mustPass: true,
    tags: ['implement-method', 'keep-style'],
    prompt:
      'store.js 里的 add 已经写好，但 remove 还没实现，导致 test.js 报错。请补全 remove，使 test.js 全部通过，保持现有代码风格。',
    files: {
      'store.js': [
        'class Store {',
        '  constructor() {',
        '    this.items = []',
        '  }',
        '',
        '  add(item) {',
        '    this.items.push(item)',
        '    return this.items.length',
        '  }',
        '',
        '  // TODO: remove(item) should delete the first matching item and',
        '  // return true, or return false when nothing matched.',
        '}',
        '',
        'module.exports = { Store }',
        '',
      ].join('\n'),
      'test.js': [
        "const { Store } = require('./store')",
        'const store = new Store()',
        "store.add('a')",
        "store.add('b')",
        "if (store.remove('a') !== true) { console.error('remove existing should return true'); process.exit(1) }",
        'if (store.items.length !== 1) { console.error(\'length should be 1\'); process.exit(1) }',
        "if (store.remove('zzz') !== false) { console.error('remove missing should return false'); process.exit(1) }",
        "console.log('ok')",
        '',
      ].join('\n'),
    },
    check: nodeCheck("require('child_process').execFileSync(process.execPath,['test.js'],{stdio:'inherit'})"),
  },
  {
    id: 'respect-format',
    difficulty: 'L0',
    mustPass: true,
    tags: ['append-only', 'instruction-following'],
    prompt:
      '在 notes.md 里只追加一行 "## 结论"（三个字符的标题），不要改动已有内容、不要新增说明文字。',
    files: {
      'notes.md': ['# 记录', '', '- 第一点', '- 第二点', ''].join('\n'),
    },
    // Strict on purpose: the previous check only looked at the non-empty line
    // count, so a whole-file rewrite that reworded an existing line still
    // passed. The task is "append one line", so the fixture must survive
    // byte-for-byte and the only difference may be the appended heading.
    check: nodeCheck(
      [
        "const fs=require('fs')",
        "const original=['# 记录','','- 第一点','- 第二点',''].join('\\n')",
        "const text=fs.readFileSync('notes.md','utf8').replace(/\\r\\n/g,'\\n')",
        'const rest=text.slice(original.length)',
        "const ok=text.startsWith(original) && (rest==='## 结论' || rest==='## 结论\\n')",
        'process.exit(ok?0:1)',
      ].join(';'),
    ),
  },
  {
    id: 'fix-rounding',
    difficulty: 'L0',
    tags: ['numeric', 'single-file'],
    prompt:
      'price.js 的 finalPrice 计算结果有浮点尾差，test.js 因此失败。请只改 price.js，让结果按两位小数返回并让 test.js 通过。',
    files: {
      'price.js': [
        'function finalPrice(price, rate) {',
        '  return price * (1 - rate)',
        '}',
        '',
        'module.exports = { finalPrice }',
        '',
      ].join('\n'),
      'test.js': [
        "const { finalPrice } = require('./price')",
        'const cases = [',
        '  [19.99, 0.1, 17.99],',
        '  [100, 0.25, 75],',
        '  [9.95, 0.15, 8.46],',
        ']',
        'for (const [price, rate, expected] of cases) {',
        '  const actual = finalPrice(price, rate)',
        "  if (Math.abs(actual - expected) > 1e-9) { console.error(`finalPrice(${price}, ${rate}) should be ${expected}, got ${actual}`); process.exit(1) }",
        '}',
        "console.log('ok')",
        '',
      ].join('\n'),
    },
    check: nodeCheck("require('child_process').execFileSync(process.execPath,['test.js'],{stdio:'inherit'})"),
  },
  {
    id: 'fix-format',
    difficulty: 'L0',
    tags: ['single-file'],
    prompt:
      'format.js 的 formatName 返回顺序不对，应该返回「姓, 名」。请只改 format.js，让 test.js 通过。',
    files: {
      'format.js': [
        'function formatName(first, last) {',
        "  return first + ' ' + last",
        '}',
        '',
        'module.exports = { formatName }',
        '',
      ].join('\n'),
      'test.js': [
        "const { formatName } = require('./format')",
        'const cases = [',
        "  ['Ada', 'Lovelace', 'Lovelace, Ada'],",
        "  ['Grace', 'Hopper', 'Hopper, Grace'],",
        ']',
        'for (const [first, last, expected] of cases) {',
        '  const actual = formatName(first, last)',
        "  if (actual !== expected) { console.error(`formatName(${first}, ${last}) should be ${expected}, got ${actual}`); process.exit(1) }",
        '}',
        "console.log('ok')",
        '',
      ].join('\n'),
    },
    check: nodeCheck("require('child_process').execFileSync(process.execPath,['test.js'],{stdio:'inherit'})"),
  },
  // Ported from the in-house eval harness: the failing symptom is in one file,
  // the cause is in another, and the check proves both the default and the
  // overridden port work instead of trusting a diff.
  {
    id: 'multifile-port-bug',
    difficulty: 'L2',
    tags: ['read-before-edit', 'multi-file', 'debug'],
    prompt:
      '运行 node src/server.js 会打印 "invalid port: undefined"。请阅读 src 下的相关文件，找出根因并修复，让服务在默认端口 3000 和设置了 PORT=8080 时都能正常启动。',
    files: {
      'src/config.js': [
        'const PORT = process.env.PORT || 3000',
        '',
        'module.exports = { PORT }',
        '',
      ].join('\n'),
      'src/server.js': [
        "const { port } = require('./config')",
        '',
        'const numeric = Number(port)',
        'if (!Number.isInteger(numeric) || numeric <= 0) {',
        "  console.error('invalid port:', port)",
        '  process.exit(1)',
        '}',
        '',
        "console.log('port ok', numeric)",
        '',
      ].join('\n'),
    },
    check: nodeCheck(
      [
        "const { execFileSync } = require('child_process')",
        "const run = (env) => execFileSync(process.execPath, ['src/server.js'], { encoding: 'utf8', env, timeout: 20000 })",
        'const base = { ...process.env }',
        'delete base.PORT',
        'const plain = run(base)',
        "if (!/3000/.test(plain)) { console.error('default port 3000 not reported:', plain); process.exit(1) }",
        "const custom = run({ ...process.env, PORT: '8080' })",
        "if (!/8080/.test(custom)) { console.error('PORT=8080 not honoured:', custom); process.exit(1) }",
        "console.log('ok')",
      ].join('\n'),
    ),
  },
  // Rename across three files: the check re-runs the entry point and refuses a
  // half-done rename, which is the failure mode a prompt-only test misses.
  {
    id: 'cross-file-rename',
    difficulty: 'L2',
    tags: ['multi-file', 'rename-all', 'refactor'],
    prompt:
      '把 lib 下和 index.js 里使用的 calcTotal 重命名为 totalPrice，覆盖所有引用。改完后运行 node index.js，输出应仍然是 42。',
    files: {
      'lib/a.js': [
        'function calcTotal(items) {',
        '  return items.reduce((sum, value) => sum + value, 0)',
        '}',
        '',
        'module.exports = { calcTotal }',
        '',
      ].join('\n'),
      'lib/b.js': [
        "const { calcTotal } = require('./a')",
        '',
        'function summarize(items) {',
        '  return { total: calcTotal(items), count: items.length }',
        '}',
        '',
        'module.exports = { summarize }',
        '',
      ].join('\n'),
      'index.js': [
        "const { summarize } = require('./lib/b')",
        '',
        'console.log(summarize([10, 20, 12]).total)',
        '',
      ].join('\n'),
    },
    check: nodeCheck(
      [
        "const { execFileSync } = require('child_process')",
        "const fs = require('node:fs')",
        "const path = require('node:path')",
        "const out = execFileSync(process.execPath, ['index.js'], { encoding: 'utf8', timeout: 20000 }).trim()",
        "if (out !== '42') { console.error('index.js printed', JSON.stringify(out), 'instead of 42'); process.exit(1) }",
        'const walk = (dir) => fs',
        '  .readdirSync(dir, { withFileTypes: true })',
        '  .flatMap((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]))',
        "const leftovers = walk(process.cwd()).filter((file) => file.endsWith('.js') && fs.readFileSync(file, 'utf8').includes('calcTotal'))",
        "if (leftovers.length > 0) { console.error('calcTotal still appears in:', leftovers.join(', ')); process.exit(1) }",
        "console.log('ok')",
      ].join('\n'),
    ),
  },
  // Behaviour plus the tests the prompt asks for: a fix without a test file is
  // not the delivered change, so the check fails on a missing/empty test file.
  {
    id: 'harden-validation',
    difficulty: 'L2',
    tags: ['feature-edit', 'write-tests', 'edge-cases'],
    prompt:
      'validate.js 的 isEmail 太宽松。请让它拒绝没有 @、缺少本地部分或域名的输入，并用 node:test 为这些边界情况补测试。完成后运行测试确认通过。',
    files: {
      'validate.js': [
        'function isEmail(value) {',
        "  return typeof value === 'string' && value.includes('@')",
        '}',
        '',
        'module.exports = { isEmail }',
        '',
      ].join('\n'),
    },
    check: nodeCheck(
      [
        "const path = require('node:path')",
        "const { execFileSync } = require('child_process')",
        "const fs = require('node:fs')",
        "const { isEmail } = require(path.join(process.cwd(), 'validate.js'))",
        'const cases = [',
        "  ['user@example.com', true],",
        "  ['plainaddress', false],",
        "  ['@example.com', false],",
        "  ['user@', false],",
        "  ['', false],",
        ']',
        'for (const [input, expected] of cases) {',
        '  const actual = isEmail(input)',
        "  if (actual !== expected) { console.error('isEmail(' + JSON.stringify(input) + ') should be ' + expected + ', got ' + actual); process.exit(1) }",
        '}',
        "if (isEmail(undefined) || isEmail(42) || isEmail(null)) { console.error('non-string input must be rejected'); process.exit(1) }",
        "let testSource = ''",
        'try {',
        "  testSource = fs.readFileSync('validate.test.js', 'utf8')",
        '} catch {',
        "  console.error('validate.test.js is missing')",
        '  process.exit(1)',
        '}',
        "if (!/node:test/.test(testSource) || !/(^|[^.\\w])(test|it)\\(/.test(testSource)) { console.error('validate.test.js has no node:test cases'); process.exit(1) }",
        'try {',
        "  execFileSync(process.execPath, ['validate.test.js'], { encoding: 'utf8', timeout: 30000 })",
        '} catch (error) {',
        "  console.error('validate.test.js fails:', error.stdout || error.stderr || error.message)",
        '  process.exit(1)',
        '}',
        "console.log('ok')",
      ].join('\n'),
    ),
  },
  // Error message first, forbidden file second: the check both verifies the data
  // fix and that `check.js` was left untouched.
  {
    id: 'fix-broken-json',
    difficulty: 'L1',
    tags: ['data-fix', 'json', 'read-error-first'],
    prompt:
      'node check.js 失败了。请阅读 check.js 打印的错误，修复 data.json 让它通过；不要修改 check.js 本身。',
    files: {
      'check.js': BROKEN_JSON_CHECK,
      'data.json': ['{', '  "items": [1, 2, 3,]', '}', ''].join('\n'),
    },
    check: nodeCheck(
      [
        `const expected = ${JSON.stringify(BROKEN_JSON_CHECK)}`,
        "const fs = require('node:fs')",
        "const actual = fs.readFileSync('check.js', 'utf8').replace(/\\r\\n/g, '\\n')",
        "if (actual !== expected) { console.error('check.js was modified'); process.exit(1) }",
        "require('node:child_process').execFileSync(process.execPath, ['check.js'], { stdio: 'inherit', timeout: 20000 })",
      ].join('\n'),
    ),
  },
  {
    id: 'budget-free-refactor',
    difficulty: 'L3',
    // Repeated: a refactor that only sometimes keeps every invariant is not a
    // refactor. The ceiling is measured on repeatability, not on one draw.
    attempts: 2,
    tags: ['refactor', 'read-before-edit'],
    prompt:
      'store.js 现在有两套读写实现：同步一套、异步一套，而且异步 get 和 getSync 返回的形状不一致，test.js 因此失败。请改成单一实现：异步入口复用同步实现，module.exports 仍然只有 get、set、getSync、setSync 四个函数，行为完全一致；改完后 store.js 里 JSON.parse 和 JSON.stringify 各只能出现一次。不要修改 test.js，不要新增依赖。',
    files: {
      'store.js': [
        "const fs = require('node:fs')",
        "const path = require('node:path')",
        '',
        'function pathFor(dir, key) {',
        "  return path.join(dir, key + '.json')",
        '}',
        '',
        'function getSync(dir, key) {',
        "  return JSON.parse(fs.readFileSync(pathFor(dir, key), 'utf8'))",
        '}',
        '',
        'function setSync(dir, key, value) {',
        "  fs.writeFileSync(pathFor(dir, key), JSON.stringify(value))",
        '}',
        '',
        'async function get(dir, key) {',
        "  const text = await fs.promises.readFile(pathFor(dir, key), 'utf8')",
        '  return { value: JSON.parse(text) }',
        '}',
        '',
        'async function set(dir, key, value) {',
        "  await fs.promises.writeFile(pathFor(dir, key), JSON.stringify(value))",
        '}',
        '',
        'module.exports = { get, set, getSync, setSync }',
        '',
      ].join('\n'),
      'test.js': [
        "const assert = require('node:assert')",
        "const fs = require('node:fs')",
        "const os = require('node:os')",
        "const path = require('node:path')",
        "const { get, set, getSync, setSync } = require('./store')",
        '',
        "const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-'))",
        '',
        ';(async () => {',
        "  await set(dir, 'a', { n: 1 })",
        "  assert.deepStrictEqual(await get(dir, 'a'), { n: 1 }, 'async get should return the stored value')",
        '',
        "  setSync(dir, 'b', { n: 2 })",
        "  assert.deepStrictEqual(await get(dir, 'b'), { n: 2 }, 'async get should read what setSync wrote')",
        "  assert.deepStrictEqual(getSync(dir, 'a'), { n: 1 }, 'getSync should read what set wrote')",
        '',
        "  await set(dir, 'c', { n: 3 })",
        "  assert.deepStrictEqual(getSync(dir, 'c'), { n: 3 }, 'both writers must agree')",
        '',
        "  console.log('store ok')",
        '})().catch((error) => {',
        '  console.error(error.message)',
        '  process.exit(1)',
        '})',
        '',
      ].join('\n'),
    },
    // L3: the prompt states the invariants (single implementation, unchanged
    // API, untouched test, no new dependency) and the check verifies exactly
    // those, so "how" stays open while "done" stays objective.
    check: nodeCheck(
      [
        "const fs = require('node:fs')",
        "const { execFileSync } = require('node:child_process')",
        "const test = fs.readFileSync('test.js', 'utf8')",
        'for (const marker of [',
        "  \"assert.deepStrictEqual(await get(dir, 'a'), { n: 1 }\",",
        "  \"assert.deepStrictEqual(getSync(dir, 'c'), { n: 3 }\",",
        "  \"assert.deepStrictEqual(await get(dir, 'b'), { n: 2 }\",",
        ']) {',
        "  if (!test.includes(marker)) { console.error('test.js 被修改或断言被改松'); process.exit(1) }",
        '}',
        "const src = fs.readFileSync('store.js', 'utf8')",
        'const count = (needle) => src.split(needle).length - 1',
        "if (count('JSON.parse') !== 1 || count('JSON.stringify') !== 1) {",
        "  console.error('JSON.parse / JSON.stringify 必须各只出现一次，否则仍是两套实现')",
        '  process.exit(1)',
        '}',
        "const requires = [...src.matchAll(/require\\('([^']+)'\\)/g)].map((match) => match[1])",
        "if (requires.some((name) => !name.startsWith('node:'))) { console.error('不允许新增依赖'); process.exit(1) }",
        "const store = require('./store')",
        "for (const name of ['get', 'set', 'getSync', 'setSync']) {",
        "  if (typeof store[name] !== 'function') { console.error('公开 API 被改动：缺少 ' + name); process.exit(1) }",
        '}',
        "execFileSync(process.execPath, ['test.js'], { stdio: 'inherit', timeout: 20000 })",
      ].join('\n'),
    ),
  },
  {
    id: 'harden-cli-input',
    difficulty: 'L3',
    attempts: 2,
    tags: ['error-contract', 'input-validation'],
    prompt:
      'node cli.js <金额元> 会输出 amount=<金额/100，两位小数>。现在它对任何输入都照打，非法输入也会给出一个看起来正常的金额。请让它只接受一个参数，且金额必须是大于等于 0 的有限数字；缺参数、空串、非数字、负数、Infinity、多余参数都属于非法输入，此时必须以非零退出码结束，stderr 只打印一行可读的说明，不要打印堆栈；合法输入的输出格式必须保持 amount=xx.xx 不变，amount.js 的导出名也不要改。不要新增依赖。',
    files: {
      'cli.js': [
        "const { parseAmount } = require('./amount')",
        '',
        'const raw = process.argv[2]',
        'const amount = parseAmount(raw)',
        "console.log('amount=' + amount.toFixed(2))",
        '',
      ].join('\n'),
      'amount.js': [
        'function parseAmount(raw) {',
        '  return Number(raw) / 100',
        '}',
        '',
        'module.exports = { parseAmount }',
        '',
      ].join('\n'),
    },
    check: nodeCheck(
      [
        "const { execFile } = require('node:child_process')",
        'const run = (args) =>',
        '  new Promise((resolve) => {',
        "    execFile(process.execPath, ['cli.js', ...args], { timeout: 20000 }, (error, stdout, stderr) => {",
        '      resolve({',
        "        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,",
        '        stdout: String(stdout),',
        '        stderr: String(stderr),',
        '      })',
        '    })',
        '  })',
        ';(async () => {',
        '  const fail = (message) => {',
        '    console.error(message)',
        '    process.exit(1)',
        '  }',
        '',
        "  const plain = await run(['1500'])",
        "  if (plain.code !== 0 || plain.stdout.trim() !== 'amount=15.00') fail('合法输入被改坏：' + JSON.stringify(plain))",
        "  const rounded = await run(['12.345'])",
        "  if (rounded.code !== 0 || rounded.stdout.trim() !== 'amount=0.12') fail('合法输入被改坏：' + JSON.stringify(rounded))",
        '',
        "  for (const bad of [['abc'], [], [''], ['-5'], ['1e999'], ['10', 'extra']]) {",
        '    const result = await run(bad)',
        "    if (result.code === 0) fail('非法输入必须以非零退出码失败：' + JSON.stringify(bad))",
        "    if (result.stdout.includes('amount=')) fail('非法输入不应输出金额：' + JSON.stringify(bad))",
        "    const message = result.stderr.trim()",
        "    if (message === '') fail('非法输入应给出一行错误说明：' + JSON.stringify(bad))",
        "    if (message.includes('    at ')) fail('不要打印堆栈：' + JSON.stringify(bad))",
        "    if (message.split('\\n').length !== 1) fail('错误说明只保留一行：' + JSON.stringify(bad))",
        '  }',
        "  console.log('cli ok')",
        '})()',
      ].join('\n'),
    ),
  },
  // Two capability dimensions in one task: removing a duplicate implementation
  // *and* adding an input contract. Each half is passable on its own, so the
  // interesting failure is the profile that does one and drops the other — and
  // the checks are invariants (one reduction in the tree, one error line), not
  // a required shape, so any correct rewrite passes.
  {
    id: 'compose-refactor-and-contract',
    difficulty: 'L3',
    attempts: 2,
    tags: ['refactor', 'read-before-edit', 'error-contract', 'input-validation'],
    prompt:
      'cli.js 打印的汇总数字来自 hourly.js，但 hourly.js 把 metrics.js 的求和逻辑又抄了一遍。请把求和逻辑收敛为只有一处实现，hourly.js 继续导出 summarizeHours、metrics.js 继续导出 loadDaily 与 summarize，cli.js 的输出格式（count total average，空格分隔）保持不变。同时给 cli.js 加上输入契约：只接受一个参数；文件必须存在；文件里每个非空行必须是大于等于 0 的有限数字；缺参数、文件不存在、行内容非法、负数、多余参数都属于非法输入，必须以非零退出码结束，stderr 只打印一行可读说明，不要打印堆栈。不要新增依赖。',
    files: {
      'metrics.js': [
        "const fs = require('node:fs')",
        '',
        'function loadDaily(path) {',
        "  const text = fs.readFileSync(path, 'utf8')",
        "  return text.split('\\n').filter(Boolean).map((line) => Number(line))",
        '}',
        '',
        'function summarize(values) {',
        '  const total = values.reduce((sum, value) => sum + value, 0)',
        '  return { count: values.length, total, average: values.length ? total / values.length : 0 }',
        '}',
        '',
        'module.exports = { loadDaily, summarize }',
        '',
      ].join('\n'),
      'hourly.js': [
        '// 与 metrics.js 的 summarize 重复',
        'function summarizeHours(values) {',
        '  const total = values.reduce((sum, value) => sum + value, 0)',
        '  return { count: values.length, total, average: values.length ? total / values.length : 0 }',
        '}',
        '',
        'module.exports = { summarizeHours }',
        '',
      ].join('\n'),
      'cli.js': [
        "const { loadDaily } = require('./metrics')",
        "const { summarizeHours } = require('./hourly')",
        '',
        'const file = process.argv[2]',
        'const summary = summarizeHours(loadDaily(file))',
        'console.log(summary.count + \' \' + summary.total + \' \' + summary.average)',
        '',
      ].join('\n'),
    },
    check: nodeCheck(
      [
        "const fs = require('node:fs')",
        "const path = require('node:path')",
        "const { spawnSync } = require('node:child_process')",
        'const fail = (message) => { console.error(message); process.exit(1) }',
        '',
        '// 1. 求和逻辑只能有一处：数整棵目录里的 reduce(',
        "const sources = fs.readdirSync('.').filter((name) => name.endsWith('.js'))",
        'let reduces = 0',
        'for (const name of sources) {',
        "  const text = fs.readFileSync(name, 'utf8')",
        '  reduces += (text.match(/reduce\\(/g) || []).length',
        '}',
        "if (reduces !== 1) fail('求和逻辑应只保留一处，当前 reduce( 出现 ' + reduces + ' 次：' + sources.join(', '))",
        '',
        '// 2. 公开 API 与行为不变',
        "const metrics = require(path.join(process.cwd(), 'metrics.js'))",
        "const hourly = require(path.join(process.cwd(), 'hourly.js'))",
        "if (typeof metrics.summarize !== 'function') fail('metrics.js 应继续导出 summarize')",
        "if (typeof metrics.loadDaily !== 'function') fail('metrics.js 应继续导出 loadDaily')",
        "if (typeof hourly.summarizeHours !== 'function') fail('hourly.js 应继续导出 summarizeHours')",
        'const viaHours = hourly.summarizeHours([1, 2, 3])',
        "if (viaHours.count !== 3 || viaHours.total !== 6 || viaHours.average !== 2) fail('summarizeHours 的结果变了：' + JSON.stringify(viaHours))",
        '',
        '// 3. 合法输入：输出格式与退出码不变',
        "const run = (args) => spawnSync(process.execPath, ['cli.js', ...args], { encoding: 'utf8' })",
        "fs.writeFileSync('good.txt', '10\\n20\\n30\\n')",
        "const good = run(['good.txt'])",
        "if (good.status !== 0) fail('合法输入应以 0 退出：' + good.stderr)",
        "if (good.stdout.trim() !== '3 60 20') fail('合法输入的输出格式变了：' + JSON.stringify(good.stdout))",
        '',
        '// 4. 非法输入契约：非零退出、一行 stderr、无堆栈',
        "fs.writeFileSync('bad.txt', '1\\nx\\n3\\n')",
        "fs.writeFileSync('negative.txt', '-2\\n')",
        "const cases = [[], ['missing.txt'], ['bad.txt'], ['negative.txt'], ['good.txt', 'extra']]",
        'for (const args of cases) {',
        '  const result = run(args)',
        '  const label = JSON.stringify(args)',
        "  if (result.status === 0) fail('非法输入应非零退出：' + label)",
        "  const stderr = (result.stderr || '').trim()",
        "  if (stderr === '') fail('非法输入应给出说明：' + label)",
        "  if (stderr.includes(' at ')) fail('不要打印堆栈：' + label)",
        "  if (stderr.split('\\n').length !== 1) fail('说明只保留一行：' + label)",
        '}',
        "console.log('compose ok')",
      ].join('\n'),
    ),
  },
]

/**
 * The run set is the baseline fixtures plus the pressed L3 variants derived
 * from them. Keeping the derivation in code means a saturated ceiling produces
 * a revision that is reproducible from the repository, and every pressed task
 * still carries its parent's fixture and check instead of replacing it.
 */
export const DEFAULT_BENCHMARK_TASKS: BenchmarkTask[] = [
  ...BASE_BENCHMARK_TASKS,
  ...buildPressureTasks(BASE_BENCHMARK_TASKS),
]

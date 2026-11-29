#!/usr/bin/env node
// 英文词表覆盖校验：渲染层每个交给 t() 的中文原文都必须有英文，反过来也不许留
// 没人用的译文（留着的是死文案，删掉源码后英文界面会悄悄退回中文或被误删）。
//
// 用法（仓库根目录或 pilot/pilot 下都能跑，路径从脚本自身位置推导）：
//   node pilot/scripts/verify-i18n.mjs
//   node pilot/scripts/verify-i18n.mjs --json      # 机器可读，供 CI 归档
//   node pilot/scripts/verify-i18n.mjs --max-report=50
//
// 为什么独立成一个脚本：pnpm test 里的 tests/i18n.test.ts 也会断言这两件事，但
// vitest 失败输出要先过 8 个用例才看到结论；这里一次给出「缺哪个 key、在哪个文件
// 第几行、几处用到」，CI 里单独一步红，看一眼就知道要改哪。
//
// 退出码：0 = 通过，1 = 有缺译或多余译文，2 = 环境/用法错误。
//
// 本文件同时是模块与 CLI：tests/i18n.test.ts 直接 `collectCoverage()` 复用同一份
// 扫描逻辑，避免测试与脚本各写一遍 TS 遍历、改了一边另一边没跟上。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
/**
 * 本脚本同时活在两种布局里：
 *   主仓库 pilot/scripts/       → 项目根 <root>/pilot/pilot
 *   独立仓库 <repo>/scripts/    → 项目根就是 <repo>
 * 只认第一种时，拆仓后的 CI 会在扫描前就 ENOENT（scandir <repo>/pilot/src/renderer/src），
 * 报的是“目录不存在”而不是“路径算错”。按 package.json 存在与否判定。
 */
const PROJECT = [join(ROOT, 'pilot', 'pilot'), resolve(HERE, '..')].find((dir) =>
  existsSync(join(dir, 'package.json')),
)
if (!PROJECT) {
  console.error('verify-i18n: 找不到项目根（没有 package.json），请在 pilot/pilot 或仓库根运行')
  process.exit(2)
}
const RENDERER = join(PROJECT, 'src', 'renderer', 'src')

const require = createRequire(join(PROJECT, 'package.json'))
const RUNNING_AS_CLI = Boolean(process.argv[1]) &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url

/** 环境错误：当命令跑时立即退出 2；被测试 import 时抛错，不能把进程杀了。 */
function fail(message) {
  if (RUNNING_AS_CLI) {
    console.error(message)
    process.exit(2)
  }
  throw new Error(message)
}

let ts
try {
  ts = require('typescript')
} catch {
  fail('verify-i18n: 找不到 typescript，先在 pilot/pilot 下 pnpm install')
}

const args = process.argv.slice(2)
const json = args.includes('--json')
const maxReportArg = args.find((arg) => arg.startsWith('--max-report='))
const maxReport = maxReportArg ? Number(maxReportArg.split('=')[1]) : 40
/** 源文件里读不出字面量、但值确实会被 t() 显示的常量表。 */
const TABLE_SOURCES = [
  { file: join(RENDERER, 'session-resources.ts'), name: 'ACCOUNT_STATE_TEXT' },
  { file: join(PROJECT, 'src', 'core', 'evolve.ts'), name: 'HOLD_HINT_TEXT' },
]

const SKIP = new Set(['i18n.ts', 'locale-en.ts'])

function sourceFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(full))
    else if (/\.tsx?$/.test(entry.name) && !SKIP.has(entry.name)) out.push(full)
  }
  return out
}

function parse(file) {
  return ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  )
}

function lineOf(source, position) {
  return source.getLineAndCharacterOfPosition(position).line + 1
}

/** `{ … } as const` / `satisfies T` 的外层不是对象字面量，往里剥一层再读。 */
function unwrapExpression(node) {
  let current = node
  while (
    current &&
    (ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isParenthesizedExpression(current) ||
      ts.isTypeAssertionExpression(current))
  ) {
    current = current.expression
  }
  return current
}

/** 某个对象字面量里所有字符串值（表驱动文案的 key 来源）。 */
function tableValues(file, name) {
  const source = parse(file)
  const values = []
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      const literal = unwrapExpression(node.initializer)
      if (literal && ts.isObjectLiteralExpression(literal)) {
        for (const property of literal.properties) {
          if (!ts.isPropertyAssignment(property)) continue
          const init = unwrapExpression(property.initializer)
          if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
            values.push(init.text)
          } else if (init && ts.isArrayLiteralExpression(init)) {
            for (const element of init.elements) {
              const item = unwrapExpression(element)
              if (ts.isStringLiteral(item) || ts.isNoSubstitutionTemplateLiteral(item)) {
                values.push(item.text)
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return values
}

/** t('…') 里出现的每个字面量 key，附带它的首个出处。 */
function usedKeys() {
  const keys = new Map()
  for (const { file, name } of TABLE_SOURCES) {
    if (!existsSync(file)) continue
    for (const text of tableValues(file, name)) {
      if (!keys.has(text)) keys.set(text, `${relative(ROOT, file)} (${name})`)
    }
  }
  for (const file of sourceFiles(RENDERER)) {
    const source = parse(file)
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 't' &&
        node.arguments.length > 0
      ) {
        const first = node.arguments[0]
        if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) {
          const where = `${relative(ROOT, file)}:${lineOf(source, first.getStart(source))}`
          if (!keys.has(first.text)) keys.set(first.text, where)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return keys
}

/** locale-en.ts 的对象键（英文词表的全部条目）。 */
function translatedKeys() {
  const file = join(RENDERER, 'locale-en.ts')
  if (!existsSync(file)) fail(`verify-i18n: 找不到 ${relative(ROOT, file)}`)
  const source = parse(file)
  const keys = new Set()
  const visit = (node) => {
    if (ts.isPropertyAssignment(node)) {
      const name = node.name
      if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
        keys.add(name.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return keys
}

/** 扫描结果：使用中的 key（附首个出处）、英文词表、缺译与无人使用项。 */
export function collectCoverage() {
  const used = usedKeys()
  const en = translatedKeys()
  return {
    literalKeys: used.size,
    translated: en.size,
    missing: [...used.entries()]
      .filter(([key]) => !en.has(key))
      .map(([key, where]) => ({ key, where })),
    unused: [...en].filter((key) => !used.has(key)).sort((a, b) => a.localeCompare(b, 'zh')),
  }
}

function report(result) {
  const { literalKeys, translated, missing, unused } = result
  if (json) {
    console.log(JSON.stringify({ literalKeys, translated, missing, unused }, null, 2))
  } else {
    console.log(
      `i18n: ${literalKeys} 个使用中的 key，英文词表 ${translated} 条，` +
        `缺译 ${missing.length}，多余 ${unused.length}`,
    )
    if (missing.length > 0) {
      console.log('\n缺少英文（补到 src/renderer/src/locale-en.ts）:')
      for (const { key, where } of missing.slice(0, maxReport)) {
        console.log(`  - ${JSON.stringify(key)}\n      首次使用：${where}`)
      }
      if (missing.length > maxReport) console.log(`  …还有 ${missing.length - maxReport} 条`)
    }
    if (unused.length > 0) {
      console.log('\n没人使用的译文（源码里已经没有这个 t() key，应从 locale-en.ts 删掉）:')
      for (const key of unused.slice(0, maxReport)) console.log(`  - ${JSON.stringify(key)}`)
      if (unused.length > maxReport) console.log(`  …还有 ${unused.length - maxReport} 条`)
    }
  }
  return missing.length === 0 && unused.length === 0 ? 0 : 1
}

// 只在被当作命令跑时输出并设退出码；被测试 import 时保持安静。
if (RUNNING_AS_CLI) {
  process.exit(report(collectCoverage()))
}

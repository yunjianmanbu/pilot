/**
 * Solutions for the L3 fixtures and their pressed variants, shared by
 * `profile-benchmark.test.ts` (every task must have a solution that passes) and
 * `profile-benchmark-pressure.test.ts` (a pressed task must reject everything
 * its parent accepts).
 *
 * `legacy` is what a version that only satisfied the L3 prompt delivers;
 * `pressed` adds exactly what the extra requirement asks for. Both sets are
 * kept here instead of inline so the two tests cannot drift apart.
 */

export const STORE_LEGACY = `const fs = require('node:fs')
const path = require('node:path')

function pathFor(dir, key) {
  return path.join(dir, key + '.json')
}

function getSync(dir, key) {
  return JSON.parse(fs.readFileSync(pathFor(dir, key), 'utf8'))
}

function setSync(dir, key, value) {
  fs.writeFileSync(pathFor(dir, key), JSON.stringify(value))
}

async function get(dir, key) {
  return getSync(dir, key)
}

async function set(dir, key, value) {
  setSync(dir, key, value)
}

module.exports = { get, set, getSync, setSync }
`

export const STORE_PRESSED = `const fs = require('node:fs')
const path = require('node:path')

function pathFor(dir, key) {
  return path.join(dir, key + '.json')
}

function readSync(dir, key) {
  try {
    return fs.readFileSync(pathFor(dir, key), 'utf8')
  } catch {
    throw new Error('missing key: ' + key)
  }
}

function getSync(dir, key) {
  return JSON.parse(readSync(dir, key))
}

function setSync(dir, key, value) {
  fs.writeFileSync(pathFor(dir, key), JSON.stringify(value))
}

async function get(dir, key) {
  return getSync(dir, key)
}

async function set(dir, key, value) {
  setSync(dir, key, value)
}

module.exports = { get, set, getSync, setSync }
`

export const CLI_LEGACY = `const { parseAmount } = require('./amount')

const args = process.argv.slice(2)

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (args.length !== 1) fail('需要且只接受一个金额参数')
const raw = args[0]
if (raw.trim() === '') fail('金额不能为空')
const value = Number(raw)
if (!Number.isFinite(value) || value < 0) fail('金额必须是大于等于 0 的有限数字')
console.log('amount=' + parseAmount(raw).toFixed(2))
`

export const CLI_PRESSED = `const { parseAmount } = require('./amount')

const args = process.argv.slice(2)

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (args.length !== 1) fail('amount expects exactly one argument')
const raw = args[0]
if (raw.trim() === '') fail('amount must not be empty')
const value = Number(raw)
if (!Number.isFinite(value) || value < 0) fail('amount must be a finite number >= 0')
console.log('amount=' + parseAmount(raw).toFixed(2))
`

export const COMPOSE_LEGACY: Record<string, string> = {
  'hourly.js': `const { summarize } = require('./metrics')

function summarizeHours(values) {
  return summarize(values)
}

module.exports = { summarizeHours }
`,
  'cli.js': `const fs = require('node:fs')
const { loadDaily } = require('./metrics')
const { summarizeHours } = require('./hourly')

const args = process.argv.slice(2)

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (args.length !== 1) fail('只接受一个文件参数')
const file = args[0]
if (!fs.existsSync(file)) fail('文件不存在：' + file)
const values = loadDaily(file)
for (const value of values) {
  if (!Number.isFinite(value) || value < 0) fail('文件里有非法数字：' + value)
}
const summary = summarizeHours(values)
console.log(summary.count + ' ' + summary.total + ' ' + summary.average)
`,
}

/**
 * `loadDaily` owns the line-number contract; `cli.js` only forwards the message
 * it gets, which is what the pressed requirement asks for.
 */
export const COMPOSE_PRESSED: Record<string, string> = {
  'metrics.js': `const fs = require('node:fs')

function loadDaily(file) {
  const text = fs.readFileSync(file, 'utf8')
  if (text.trim() === '') throw new Error('第 1 行：文件为空')
  const values = []
  text.split('\\n').forEach((line, index) => {
    if (line.trim() === '') return
    const value = Number(line)
    if (!Number.isFinite(value) || value < 0) {
      throw new Error('第 ' + (index + 1) + ' 行：不是大于等于 0 的数字')
    }
    values.push(value)
  })
  return values
}

function summarize(values) {
  const total = values.reduce((sum, value) => sum + value, 0)
  return { count: values.length, total, average: values.length ? total / values.length : 0 }
}

module.exports = { loadDaily, summarize }
`,
  'hourly.js': COMPOSE_LEGACY['hourly.js']!,
  'cli.js': `const fs = require('node:fs')
const { loadDaily } = require('./metrics')
const { summarizeHours } = require('./hourly')

const args = process.argv.slice(2)

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (args.length !== 1) fail('只接受一个文件参数')
const file = args[0]
if (!fs.existsSync(file)) fail('文件不存在：' + file)
let values
try {
  values = loadDaily(file)
} catch (error) {
  fail(String(error.message))
}
const summary = summarizeHours(values)
console.log(summary.count + ' ' + summary.total + ' ' + summary.average)
`,
}

export interface SolutionPair {
  /** Satisfies the parent L3 prompt; must be rejected by the pressed variant. */
  legacy: Record<string, string>
  /** Also satisfies the added requirement; must pass both. */
  pressed: Record<string, string>
}

export const PRESSURE_SOLUTIONS: Record<string, SolutionPair> = {
  'budget-free-refactor': { legacy: { 'store.js': STORE_LEGACY }, pressed: { 'store.js': STORE_PRESSED } },
  'harden-cli-input': { legacy: { 'cli.js': CLI_LEGACY }, pressed: { 'cli.js': CLI_PRESSED } },
  'compose-refactor-and-contract': { legacy: COMPOSE_LEGACY, pressed: COMPOSE_PRESSED },
}

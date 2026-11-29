#!/usr/bin/env node
// 指令文件（每轮注入给模型的 PILOT.md / AGENTS.md）的预算账本。
//
// 这是个预算问题，不是字节数问题。注入额度是固定的（单文件 24 KB、合计 32000
// 字符，定义在 pilot/pilot/src/main/instructions.ts 的 MAX_FILE_BYTES /
// MAX_TOTAL_CHARS），每往 AGENTS.md 加一节，就挤掉另一节的位置——超了不会报错，
// 只会注入开头并在界面弹「项目指令文件未完整加载」。所以默认输出的是「每一节花了
// 多少预算」，而不是等撞墙才告诉你失败了：先看钱花在哪，再决定哪节压根不该放这里。
//
// 取舍原则：高频硬约束（定位、约定、反直觉的坑）留在 AGENTS.md，低频操作手册
// （发版、同步、配图、台账）写 pilot/docs/agent-command-reference.md，这里只留
// 「何时用 + 一条命令 + 指针」。本脚本按字节降序列出最该外移的章节。
//
// 上限只从源码读，不在这里写第二份数字：源码改了上限，本脚本自动跟上；
// pilot/pilot/tests/instructions-size.test.ts 再断言一次两边一致。
//
// 用法（仓库根目录）：
//   node pilot/scripts/verify-instructions.mjs                 # 预算账本 + 超限退出码 1
//   node pilot/scripts/verify-instructions.mjs --sections=12   # 列出前 12 节（默认 8）
//   node pilot/scripts/verify-instructions.mjs --json          # 结构化输出
//   node pilot/scripts/verify-instructions.mjs --root=<目录>    # 检查别的工作区的指令文件
//   node pilot/scripts/verify-instructions.mjs --source=<文件>  # 指定 instructions.ts
//
// 退出码：0 = 两个文件都能完整注入（或该目录没有指令文件，跳过）；1 = 会截断；
// 2 = 用法错误 / 读不到 instructions.ts / 解析不出上限。
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const INSTRUCTION_FILES = ['PILOT.md', 'AGENTS.md']
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_TOP = 8
/** 单节占文件的比例超过这个值，就标成「大头」，写的时候该先想它值不值。 */
const HEAVY_SECTION_SHARE = 0.08

function usage() {
  console.error(
    [
      '用法: node pilot/scripts/verify-instructions.mjs [--json] [--sections=N] [--root=<目录>] [--source=<instructions.ts>]',
      '退出码: 0 = 可完整注入 / 无指令文件，1 = 会被截断，2 = 用法错误或读不到上限。',
    ].join('\n'),
  )
}

function parseArgs(argv) {
  const options = { json: false, top: DEFAULT_TOP, root: '', source: '' }
  for (const arg of argv) {
    if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') return { help: true, options }
    else if (arg.startsWith('--top=') || arg.startsWith('--sections=')) {
      const value = Number(arg.slice(arg.indexOf('=') + 1))
      if (!Number.isInteger(value) || value < 1) throw new Error(`--sections 需要正整数，收到 ${arg}`)
      options.top = value
    } else if (arg.startsWith('--root=')) options.root = arg.slice('--root='.length)
    else if (arg.startsWith('--source=')) options.source = arg.slice('--source='.length)
    else throw new Error(`未知参数 ${arg}`)
  }
  return { help: false, options }
}

/**
 * 工作区根 = 模型真正读指令的那个目录。默认从脚本自身位置往上找含指令文件的
 * 目录（脚本在 <root>/pilot/scripts/），所以换机器、拆仓后都不用改路径。
 */
function resolveRoot(explicit) {
  if (explicit) return resolve(explicit)
  let current = SCRIPT_DIR
  for (let depth = 0; depth < 6; depth += 1) {
    if (INSTRUCTION_FILES.some((name) => existsSync(join(current, name)))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  current = SCRIPT_DIR
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(current, 'pilot', 'pilot'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return process.cwd()
}

function resolveSource(root, explicit) {
  if (explicit) return resolve(explicit)
  const candidates = [
    join(root, 'pilot', 'pilot', 'src', 'main', 'instructions.ts'),
    join(root, 'src', 'main', 'instructions.ts'),
    join(SCRIPT_DIR, '..', 'pilot', 'src', 'main', 'instructions.ts'),
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

/** 只接受 `24 * 1024` / `32_000` / `4096` 这类纯算术，不 eval 源码里的任何表达式。 */
function evalByteExpression(expression, name) {
  const compact = expression.replace(/_/g, '').trim()
  if (!/^[\d\s*]+$/.test(compact)) {
    throw new Error(`instructions.ts 的 ${name} 不是纯数字乘法表达式：${expression.trim()}`)
  }
  return compact.split('*').reduce((total, part) => total * Number(part.trim()), 1)
}

function readLimits(sourcePath) {
  if (!existsSync(sourcePath)) throw new Error(`读不到 ${sourcePath}`)
  const text = readFileSync(sourcePath, 'utf8')
  const fileMatch = text.match(/MAX_FILE_BYTES\s*=\s*([^\n]+)/)
  const totalMatch = text.match(/MAX_TOTAL_CHARS\s*=\s*([^\n]+)/)
  if (!fileMatch || !totalMatch) {
    throw new Error(`${sourcePath} 里找不到 MAX_FILE_BYTES / MAX_TOTAL_CHARS，上限口径变了，请先修脚本`)
  }
  return {
    maxFileBytes: evalByteExpression(fileMatch[1], 'MAX_FILE_BYTES'),
    maxTotalChars: evalByteExpression(totalMatch[1], 'MAX_TOTAL_CHARS'),
  }
}

/**
 * 复刻 instructions.ts 的 loadProjectInstructionsDetailed：按字节截断、按字符扣
 * 合计额度、BOM 不计入字符数，这样脚本报的就是模型真正会看到的内容量。
 */
function measure(root, limits) {
  let remaining = limits.maxTotalChars
  const files = []
  for (const name of INSTRUCTION_FILES) {
    if (remaining <= 0) break
    const target = join(root, name)
    if (!existsSync(target)) continue
    const info = statSync(target)
    if (!info.isFile()) continue
    const length = Math.min(info.size, limits.maxFileBytes)
    let content = ''
    if (length > 0) {
      const raw = readFileSync(target).subarray(0, length).toString('utf8')
      content = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    }
    if (!content.trim()) continue
    const kept = content.slice(0, remaining)
    const overFileCap = info.size > limits.maxFileBytes
    const overTotalCap = kept.length < content.length
    files.push({
      name,
      bytes: info.size,
      chars: kept.length,
      overFileCap,
      overTotalCap,
      truncated: overFileCap || overTotalCap,
      overFileBytes: Math.max(0, info.size - limits.maxFileBytes),
      droppedChars: content.length - kept.length,
    })
    remaining -= kept.length
  }
  return { files, remaining, usedChars: limits.maxTotalChars - remaining }
}

/** 按最近的标题切段，用来回答「预算花在哪一节」，而不是只说总共超了多少。 */
function sectionSizes(target, top) {
  const lines = readFileSync(target, 'utf8').split('\n')
  const total = lines.reduce((sum, line) => sum + Buffer.byteLength(`${line}\n`, 'utf8'), 0)
  const sections = []
  let current = { title: '(正文开头)', bytes: 0 }
  for (const line of lines) {
    const heading = /^#{1,3}\s+(.*)$/.exec(line)
    if (heading) {
      if (current.bytes > 0) sections.push(current)
      current = { title: heading[1].trim(), bytes: 0 }
    }
    current.bytes += Buffer.byteLength(`${line}\n`, 'utf8')
  }
  if (current.bytes > 0) sections.push(current)
  return sections
    .map((section) => ({
      ...section,
      share: total > 0 ? section.bytes / total : 0,
      heavy: total > 0 && section.bytes / total > HEAVY_SECTION_SHARE,
    }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, top)
}

function main() {
  let parsed
  try {
    parsed = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`)
    usage()
    return 2
  }
  if (parsed.help) {
    usage()
    return 0
  }
  const { options } = parsed
  const root = resolveRoot(options.root)
  const source = resolveSource(root, options.source)

  let limits
  try {
    limits = readLimits(source)
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  const report = measure(root, limits)
  const failed = report.files.filter((file) => file.truncated)
  const ok = failed.length === 0
  // 不管超没超都把账本算出来：取舍要在还有余量时做，不是撞墙后才想。
  const sections = []
  for (const file of report.files) {
    for (const section of sectionSizes(join(root, file.name), options.top)) {
      sections.push({ file: file.name, ...section })
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          root,
          source,
          limits,
          files: report.files,
          usedChars: report.usedChars,
          remainingChars: report.remaining,
          sections,
          ok,
        },
        null,
        2,
      ),
    )
    return ok ? 0 : 1
  }

  console.log(`指令文件注入检查：${root}`)
  console.log(
    `上限：单文件 ${limits.maxFileBytes} 字节，合计 ${limits.maxTotalChars} 字符（读自 ${source}）`,
  )
  if (report.files.length === 0) {
    console.log('跳过：该目录没有 PILOT.md / AGENTS.md，没有会被注入的指令文件。')
    return 0
  }
  for (const file of report.files) {
    const state = file.truncated ? 'FAIL' : 'OK  '
    const detail = file.overFileCap
      ? `超出单文件上限 ${file.overFileBytes} 字节，模型只看得到前 ${limits.maxFileBytes} 字节`
      : file.overTotalCap
        ? `合计字符超限，尾部 ${file.droppedChars} 字符不会被注入`
        : '会完整注入'
    console.log(`  ${state} ${file.name.padEnd(10)} ${String(file.bytes).padStart(7)} 字节  ${String(file.chars).padStart(6)} 字符  ${detail}`)
  }
  console.log(`  合计 ${report.usedChars} / ${limits.maxTotalChars} 字符，剩余 ${report.remaining} 字符`)

  if (sections.length > 0) {
    const heaviest = sections[0]
    console.log('')
    console.log(
      `预算花在哪（单节 >${Math.round(HEAVY_SECTION_SHARE * 100)}% 标 [!]；写的时候先问：这节每轮都要读吗？）`,
    )
    for (const section of sections) {
      const share = `${Math.round(section.share * 100)}%`.padStart(4)
      const flag = section.heavy ? '[!]' : '   '
      console.log(`  ${flag} ${String(section.bytes).padStart(6)} B ${share}  ${section.title}`)
    }
    console.log(
      `  外移原则：低频操作书（发版 / 同步 / 配图 / 台账）整节搬到 pilot/docs/agent-command-reference.md，` +
        `这里只留「何时用 + 一条命令 + 指针」；定位、约定、反直觉的坑才是每轮都值得花的钱。`,
    )
    if (heaviest?.heavy) {
      console.log(`  当前最大一笔是「${heaviest.title}」（${heaviest.bytes} B），先确认它是不是真的每轮都要读。`)
    }
  }

  if (ok) {
    console.log('')
    console.log('通过：两个文件都会被完整注入。')
    return 0
  }

  console.log('')
  console.log('超限：超出部分不会进模型，界面每轮都会报「项目指令文件未完整加载」。')
  console.log('先按上面的账本决定搬哪一节，别先想怎么压缩措辞——压字数的收益比外移一节小一个量级。')
  console.log('搬完再跑一次本命令。')
  return 1
}

process.exitCode = main()

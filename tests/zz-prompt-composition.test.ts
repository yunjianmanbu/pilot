/**
 * 临时探针：打印评测环境（裸克隆项目）下 buildSystemPrompt 的分段与默认工具 schema 字符数。
 * 用完即删，不进入入库测试。
 */
import { writeFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { it } from 'vitest'
import { buildSystemPrompt } from '../src/main/agent/prompt'
import { pilotTools } from '../src/main/agent/tools'
import { filterDeferredTools } from '../src/main/agent/tools/groups'

it('dump bench prompt composition', () => {
  const repoRoot = join(__dirname, '..', '..', '..')
  const clone = join(repoRoot, 'tmp', 'bench', 'runs', 'pilot-csv-quoting-11')
  const topLevel = readdirSync(clone)
    .map((n) => (statSync(join(clone, n)).isDirectory() ? `${n}/` : n))
    .join(' ')
  const prompt = buildSystemPrompt({
    root: clone,
    topLevel,
    locale: 'zh-CN',
    localePinned: false,
    memory: [],
    profile: null,
    globalProfile: null,
    userProfile: null,
    plan: null,
    selfUpdate: false,
    projectInstructions: [],
    skills: [],
      shellMode: true,
    shellInterpreter: 'Git Bash (POSIX bash syntax)',
    approvalMode: 'auto',
    sandboxed: false,
  })
  const parts = prompt.split(/\n\n+/)
  const out: string[] = []
  out.push(`SYSTEM chars=${prompt.length} parts=${parts.length}`)
  for (const p of parts.sort((a, b) => b.length - a.length)) {
    out.push(`${String(p.length).padStart(6)}c | ${p.slice(0, 70).replace(/\n/g, ' ⏎ ')}`)
  }
  const tools = filterDeferredTools(pilotTools, new Set())
  const rows = tools.map((t) => {
    const s = JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema })
    return { name: t.name, chars: s.length }
  })
  rows.sort((a, b) => b.chars - a.chars)
  out.push('')
  out.push(`DEFAULT TOOLS count=${rows.length} chars=${rows.reduce((a, r) => a + r.chars, 0)}`)
  for (const r of rows) out.push(`${String(r.chars).padStart(6)}c | ${r.name}`)
  writeFileSync(join(repoRoot, 'tmp', 'bench', 'pilot-prompt-composition.txt'), out.join('\n'))
})

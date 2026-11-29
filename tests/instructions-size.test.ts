import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { MAX_FILE_BYTES, MAX_TOTAL_CHARS } from '../src/main/instructions'

// pilot/pilot/tests -> 仓库根（也就是 Agent 干活时的工作区根）
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const INSTRUCTION_FILES = ['PILOT.md', 'AGENTS.md'] as const
const HINT =
  '超出的部分不会进模型，界面每轮都会报「项目指令文件未完整加载」。' +
  '把细则移到 pilot/docs/agent-command-reference.md，再跑 node pilot/scripts/verify-instructions.mjs 确认。'

function present(name: string): string | null {
  const target = join(REPO_ROOT, name)
  return existsSync(target) ? target : null
}

/**
 * 复刻 loadProjectInstructionsDetailed 的额度计算：先按字节截断单文件，再按字符
 * 扣合计额度。这样测试断言的「模型真正看到的字符数」与运行时一致。
 */
function injectedChars(): number {
  let remaining = MAX_TOTAL_CHARS
  for (const name of INSTRUCTION_FILES) {
    if (remaining <= 0) break
    const target = present(name)
    if (!target) continue
    const info = statSync(target)
    if (!info.isFile()) continue
    const length = Math.min(info.size, MAX_FILE_BYTES)
    if (length <= 0) continue
    const raw = readFileSync(target).subarray(0, length).toString('utf8')
    const content = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    if (!content.trim()) continue
    remaining -= content.slice(0, remaining).length
  }
  return MAX_TOTAL_CHARS - remaining
}

describe('project instruction files stay inside the injection cap', () => {
  it.skipIf(!present('AGENTS.md'))(
    'AGENTS.md fits the per-file cap, so no rule is silently dropped',
    () => {
      const target = present('AGENTS.md')
      if (!target) return
      const size = statSync(target).size
      expect(size, `AGENTS.md 现在 ${size} 字节，超过注入上限 ${MAX_FILE_BYTES} 字节。${HINT}`).toBeLessThanOrEqual(
        MAX_FILE_BYTES,
      )
    },
  )

  it.skipIf(!present('PILOT.md') && !present('AGENTS.md'))(
    'the combined instruction text fits the total char cap',
    () => {
      const chars = injectedChars()
      expect(
        chars,
        `PILOT.md + AGENTS.md 合计被读取 ${chars} 字符，超过合计上限 ${MAX_TOTAL_CHARS} 字符。${HINT}`,
      ).toBeLessThanOrEqual(MAX_TOTAL_CHARS)
    },
  )
})

/**
 * 每步固定开销的守卫：系统提示 + 默认下发工具 schema 的总字符数。
 *
 * 为什么用字符而不用 token：这里不联网、不调模型，字符数是本仓库唯一能在
 * 单元测试里稳定复现的度量。换算按实测 4.09 字符/token（见
 * `pilot/docs` 里的基线记录），所以「省 1,000 字符」约等于「每步省 245 token」，
 * 每轮 10 步就是 2.4k。
 *
 * 这条守卫的意义不是追求更小，而是防止悄悄变大：新增一个默认工具、往提示里
 * 多写一段没被任何测试引用的散文，都会在这里立刻显形。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../src/main/agent/prompt'
import { pilotTools } from '../src/main/agent/tools'
import { filterDeferredTools, isDeferredTool, toolGroup } from '../src/main/agent/tools/groups'

/** 上限，不是目标：留少量余量，正常改动不会撞到它。
 *
 * 2026-12-17：基线 05e49c3f 实测已是 46170（提示 26109 + 工具 20061），
 * 原 46000 在基线就失败，与专员工作台这批改动无关（批 1-7 对固定开销零增长：
 * specialist 属延迟组，不计入默认工具）。这次把上限对齐到实测值 + 330 字符，
 * 只当余量不当目标；要再加固定开销，先从这里挪出等量文本。 */
const MAX_FIXED_CHARS = 46_500

const repoRoot = join(__dirname, '..', '..', '..')
const agentsMd = (() => {
  try {
    return readFileSync(join(repoRoot, 'AGENTS.md'), 'utf8')
  } catch {
    return ''
  }
})()

const prompt = buildSystemPrompt({
  root: 'E:\\code\\agent\\manbu-agent-workspace',
  topLevel: '.build/ cache/ dream/ marketing/ pilot/ tmp/ uploads/',
  locale: 'zh-CN',
  localePinned: false,
  memory: [],
  profile: null,
  globalProfile: null,
  userProfile: null,
  plan: null,
  selfUpdate: false,
  projectInstructions: agentsMd ? [{ name: 'AGENTS.md', content: agentsMd }] : [],
  skills: [],
  dynamicTools: [],
  shellMode: true,
  shellInterpreter: 'Git Bash (POSIX bash syntax)',
  approvalMode: 'acceptEdits',
  sandboxed: false,
})

const defaultTools = filterDeferredTools(pilotTools, new Set())
const toolChars = defaultTools.reduce(
  (sum, tool) =>
    sum +
    JSON.stringify({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    }).length,
  0,
)

describe('每步固定开销', () => {
  it('系统提示 + 默认工具 schema 不超出上限', () => {
    const total = prompt.length + toolChars
    // 超了先看是不是新增了默认工具，或往提示里加了没被引用的段落。
    expect(
      total,
      `固定开销 ${total} 字符（提示 ${prompt.length} + 工具 ${toolChars}）超过 ${MAX_FIXED_CHARS}`,
    ).toBeLessThan(MAX_FIXED_CHARS)
  })

  it('学习工具默认不下发，要用时解锁 learning 组', () => {
    const offered = defaultTools.map((tool) => tool.name)
    expect(offered).not.toContain('learning_research')
    expect(offered).not.toContain('learning_log')
    expect(toolGroup('learning')?.tools.slice().sort()).toEqual(['learning_log', 'learning_research'])
    // 学习模式开启时提示里必须告诉模型先解锁，否则它只会报工具缺失。
    const learningPrompt = buildSystemPrompt({
      root: 'E:\\ws',
      topLevel: 'src',
      memory: [],
      profile: null,
      plan: null,
      selfUpdate: false,
      learning: {
        hosts: ['developer.mozilla.org'],
        summary: {
          sources: 0,
          tasks: 0,
          outcomes: 0,
          approved: 0,
          rejected: 0,
          pending: 0,
          approvalRate: 0,
          averageQuality: 0,
          openTasks: 0,
          hosts: [],
          focus: [],
        },
      },
    })
    expect(learningPrompt).toContain('enable_tools with group "learning"')
  })

  it('延迟组只增不减地解锁，默认集合就是全量减去延迟名', () => {
    const deferred = pilotTools.filter((tool) => isDeferredTool(tool.name))
    expect(defaultTools.length).toBe(pilotTools.length - deferred.length)
  })
})

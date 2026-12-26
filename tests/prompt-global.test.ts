import { describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../src/main/agent/prompt'
import { ADVICE_PROTOCOL_LINES, ADVICE_PROTOCOL_TITLE } from '../src/main/agent/prompt'
import { ANSWER_SHAPE_LINES, ANSWER_SHAPE_TITLE } from '../src/main/agent/prompt'
import { summarizeLearning } from '../src/main/agent/learning'
import type { ProfileVersion } from '../src/shared/types'

function profile(version: number, addendum: string): ProfileVersion {
  return {
    id: `profile-${version}`,
    version,
    status: 'active',
    promptAddendum: addendum,
    strategy: {},
    rationale: 'test',
    source: 'promoted',
    scope: 'global',
    evidence: {
      runs: 4,
      failures: 0,
      avgSteps: 3,
      avgTokens: 100,
      positive: 1,
      negative: 0,
    },
    createdAt: new Date().toISOString(),
  }
}

describe('buildSystemPrompt global layers', () => {
  it('injects user-level instructions and the global profile before the workspace profile', () => {
    const prompt = buildSystemPrompt({
      root: 'E:\\work\\acme',
      topLevel: 'src',
      memory: [],
      profile: profile(2, 'Workspace rule: use pnpm in this repository.'),
      globalProfile: profile(1, 'Global rule: verify the narrowest check after edits.'),
      globalInstructions: [{ name: 'PILOT.md (global)', content: 'Answer in Chinese.' }],
      plan: null,
      selfUpdate: false,
    })

    const globalInstructionsAt = prompt.indexOf('Answer in Chinese.')
    const globalProfileAt = prompt.indexOf('Global rule: verify the narrowest check')
    const workspaceProfileAt = prompt.indexOf('Workspace rule: use pnpm')
    expect(globalInstructionsAt).toBeGreaterThan(0)
    expect(globalProfileAt).toBeGreaterThan(globalInstructionsAt)
    expect(workspaceProfileAt).toBeGreaterThan(globalProfileAt)
    expect(prompt).toContain('Global operating profile v1')
    expect(prompt).toContain('Workspace operating profile v2')
  })
})

describe('buildSystemPrompt turn boundary', () => {
  it('closes earlier turns so only the newest user message is worked on', () => {
    const text = buildSystemPrompt({
      root: 'E:\\work\\acme',
      topLevel: 'src',
      memory: [],
      profile: null,
      plan: null,
      selfUpdate: false,
    })
    expect(text).toContain('Only the newest user message is the task for this turn')
    expect(text).toContain('Earlier turns are closed')
    expect(text).toContain('never resume them, repeat their findings')
    expect(text).toContain('ask before continuing it')
    // A rule alone did not stop the drift: the model still followed older work
    // that dominated the prompt. Naming the request up front and re-checking it
    // per tool call is where the drift becomes visible.
    expect(text).toContain("Name this turn's request in one line at the start of the answer")
    expect(text).toContain('before each tool call check that the call serves it')
  })

  it('lets a continuation turn carry on the open task instead', () => {
    const text = buildSystemPrompt({
      root: 'E:\\work\\acme',
      topLevel: 'src',
      memory: [],
      profile: null,
      plan: null,
      selfUpdate: false,
      continuation: true,
    })
    // A resume or plan carry-on exists to finish the previous task, so sending
    // "never resume them" with it contradicted its own reason to run.
    expect(text).not.toContain('never resume them')
    expect(text).toContain('This turn is an explicit continuation')
    expect(text).toContain('Work that belongs to a different, finished task is still closed')
  })
})

describe('buildSystemPrompt memory age', () => {
  const base = {
    root: 'E:\\work\\acme',
    topLevel: 'src',
    profile: null,
    plan: null,
    selfUpdate: false,
  }

  it('marks old entries with their age so they are re-verified, not trusted', () => {
    const old = new Date(Date.now() - 90 * 86_400_000).toISOString()
    const text = buildSystemPrompt({
      ...base,
      memory: [
        {
          id: 'm1',
          content: '根目录没有 tsconfig.json',
          source: 'reflection',
          category: 'negative',
          createdAt: old,
        },
      ],
    })
    expect(text).toContain('[negative/reflection · 90 天前]')
    expect(text).toContain('Verify it against the workspace before acting on it')
  })

  it('leaves a fresh entry unmarked', () => {
    const text = buildSystemPrompt({
      ...base,
      memory: [
        {
          id: 'm2',
          content: '脚本入口在 pilot/scripts',
          source: 'agent',
          category: 'fact',
          createdAt: new Date().toISOString(),
        },
      ],
    })
    expect(text).toContain('[fact/agent] 脚本入口在 pilot/scripts')
  })
})

describe('buildSystemPrompt analysis gate', () => {
  const base = {
    root: 'E:\\work\\acme',
    topLevel: 'src',
    memory: [],
    profile: null,
    plan: null,
    selfUpdate: false,
  }

  it('sends the read-only analysis rules only on an analysis turn', () => {
    const analysis = buildSystemPrompt({ ...base, analysis: true })
    const change = buildSystemPrompt({ ...base, analysis: false })
    expect(analysis).toContain('Read-only analysis')
    expect(analysis).toContain('Do not edit files')
    expect(analysis).toContain('Target at most about 20 tool calls')
    // A change request used to receive "Do not edit files" as well, which is
    // how a one-line edit request came back as a code report.
    expect(change).not.toContain('Do not edit files')
    expect(change).not.toContain('Target at most about 20 tool calls')
    expect(change).toContain('Request type comes from the newest user message alone')
  })

  it('two paths carry the runtime-check rules and the ask-for-missing-credentials rule', () => {
    const analysis = buildSystemPrompt({ ...base, analysis: true })
    const change = buildSystemPrompt({ ...base, analysis: false })
    for (const text of [analysis, change]) {
      expect(text).toContain('Runtime checks (when the user asks whether something actually works')
      expect(text).toContain('ask the user for exactly that in one short message')
      expect(text).toContain('Ask the user for a missing credential by name')
      expect(text).toContain('within about 10 tool calls you should have made the first real call')
    }
    // 被误判成只读分析时，真实接口调用不能被只读规则卡死。
    expect(analysis).toContain('make the real call and ask for any missing credential')
  })
})

describe('buildSystemPrompt thinking language', () => {
  const base = {
    root: 'E:\\work\\acme',
    topLevel: 'src',
    memory: [],
    profile: null,
    plan: null,
    selfUpdate: false,
  }

  it('leaves the thinking language to the model by default and pins it only when forced', () => {
    // 默认关（设置项「思考强制用界面语言」）：不下发任何思考语言规则，模型自选最省。
    const free = buildSystemPrompt({ ...base, locale: 'zh-CN' })
    expect(free).not.toContain('Thinking is different')
    expect(free).not.toContain('reasoning/thinking block')
    expect(free).toContain('Answer in the language the user writes in')

    // 打开后思考固定到界面语言，不是用户提问的语言。
    const chinese = buildSystemPrompt({ ...base, locale: 'zh-CN', forceThinkingLocale: true })
    expect(chinese).toContain('Thinking is different')
    expect(chinese).toContain(
      'Write every reasoning/thinking block in Simplified Chinese, the language the app UI and system use',
    )
    // The answer still follows whoever is writing; thinking is the part that
    // is pinned to the app language.
    expect(chinese).toContain('Answer in the language the user writes in')

    const english = buildSystemPrompt({ ...base, locale: 'en', forceThinkingLocale: true })
    expect(english).toContain(
      'Write every reasoning/thinking block in English, the language the app UI and system use',
    )
    expect(english).not.toContain('written in Simplified Chinese')
  })

  it('keeps the answer in the pinned app language instead of the request language', () => {
    const pinnedEnglish = buildSystemPrompt({ ...base, locale: 'en', localePinned: true })
    expect(pinnedEnglish).toContain('Answer in English')
    expect(pinnedEnglish).toContain('the user pinned the app language to English in Settings')
    // Headings and the closing marker must not fall back to the request language.
    expect(pinnedEnglish).toContain('Translate the headings into English')
    expect(pinnedEnglish).not.toContain("Translate the headings into the user's language")
  })

  it('keeps identifiers untranslated inside a thinking block', () => {
    const text = buildSystemPrompt({ ...base, locale: 'en' })
    expect(text).toContain('Keep code, paths, commands, identifiers and quoted text exactly as written')
  })
})

describe('buildSystemPrompt 不注入学习模式说明', () => {
  const base = {
    root: 'E:\\work\\acme',
    topLevel: 'src',
    memory: [],
    profile: null,
    plan: null,
    selfUpdate: false,
  }

  it('学习模式开启时，系统提示里也不含学习说明或账本摘要', () => {
    const summary = summarizeLearning([
      { at: '2026-01-01T00:00:00.000Z', kind: 'source', id: 's1', host: 'nodejs.org' },
      { at: '2026-01-01T00:01:00.000Z', kind: 'task', id: 't1', title: 'A' },
    ])
    const text = buildSystemPrompt({ ...base, learning: { hosts: ['nodejs.org'], summary } })
    expect(text).not.toContain('Autonomous learning mode is ON')
    expect(text).not.toContain('read-only GET/HEAD')
    expect(text).not.toContain('Learning ledger so far')
    expect(text).not.toContain('Focus for this iteration')
    expect(text).not.toContain('Autonomous learning exploration is OFF')
  })

  it('学习模式关闭时也不再注入 OFF 说明，也不提网络限制', () => {
    const text = buildSystemPrompt(base)
    expect(text).not.toContain('Autonomous learning exploration is OFF')
    expect(text).not.toContain('Autonomous learning mode is ON')
  })
})

describe('buildSystemPrompt delegation', () => {
  function prompt(): string {
    return buildSystemPrompt({
      root: 'E:\\work\\acme',
      topLevel: 'src',
      memory: [],
      profile: null,
      plan: null,
      selfUpdate: false,
    })
  }

  it('delegates wide discovery and keeps known-file lookups local', () => {
    const text = prompt()
    expect(text).toContain('Use the explore tool when')
    expect(text).toContain('isolated context')
    expect(text).toContain('Do not delegate a lookup whose file you already know')
  })

  it('adds the analysis-specific discovery rule only on an analysis turn', () => {
    // These two lines are part of the read-only analysis block, which a change
    // request no longer receives; the general delegation rule above covers it.
    expect(prompt()).not.toContain('hand one narrow scope to explore')
    const analysis = buildSystemPrompt({
      root: 'E:\\work\\acme',
      topLevel: 'src',
      memory: [],
      profile: null,
      plan: null,
      selfUpdate: false,
      analysis: true,
    })
    expect(analysis).toContain('hand one narrow scope to explore')
    expect(analysis).toContain('once you know the module, read it directly')
  })

  it('treats a subagent summary as a lead and keeps unproven work in the parent', () => {
    const text = prompt()
    expect(text).toContain('Treat a subagent summary as a lead, not as verified truth')
    expect(text).toContain('may run whitelisted checks itself (run_check)')
    expect(text).toContain('still unproven until you run a check')
  })
})

describe('buildSystemPrompt recommendation protocol', () => {
  const base = {
    root: 'E:\\work\\acme',
    topLevel: 'src',
    memory: [],
    profile: null,
    plan: null,
    selfUpdate: false,
  }

  it('ships the protocol on every turn, not only on a specific request kind', () => {
    // The user adopts recommendations without asking for the reasoning, so the
    // rules have to hold for a question answer, a review and a change request
    // alike; gating this block on one branch would leave the others unguarded.
    for (const text of [
      buildSystemPrompt(base),
      buildSystemPrompt({ ...base, analysis: true }),
      buildSystemPrompt({ ...base, continuation: true }),
      buildSystemPrompt({ ...base, approvalMode: 'auto' }),
    ]) {
      expect(text).toContain(ADVICE_PROTOCOL_TITLE)
      for (const line of ADVICE_PROTOCOL_LINES) expect(text).toContain(line)
    }
  })

  it('requires a landing point, a risk level and one proving command per item', () => {
    const text = buildSystemPrompt(base)
    expect(text).toContain('landing point (file:line)')
    expect(text).toContain('one command that proves it')
    // Naming the condition under which an item is dropped is what turns the rule
    // from a style preference into a filter.
    expect(text).toContain('Delete what you cannot place or cannot verify')
  })

  it('demands the withdrawal of an overturned claim and the list of what is skipped', () => {
    const text = buildSystemPrompt(base)
    expect(text).toContain('spend one line withdrawing or downgrading it')
    expect(text).toContain('Never silently replace it')
    expect(text).toContain('Also list what you deliberately do NOT do')
    // The last gate: an item nobody can break down must become an observation.
    expect(text).toContain('what breaks first')
  })

  it('ends on one decision point instead of several options', () => {
    const text = buildSystemPrompt(base)
    expect(text).toContain('end with one decision point')
    expect(text).toContain('Separate what a tool proved in this run from what you inferred')
  })
})

describe('buildSystemPrompt completion contract', () => {
  function prompt(): string {
    return buildSystemPrompt({
      root: 'E:\\work\\acme',
      topLevel: 'src',
      memory: [],
      profile: null,
      plan: null,
      selfUpdate: false,
    })
  }

  it('separates questions from change requests and specifies the final shape', () => {
    const text = prompt()
    expect(text).toContain('Completion contract:')
    expect(text).toContain('A question needs a direct answer')
    expect(text).toContain('A change request needs the change, not a proposal')
    expect(text).toContain('Result (what changed and which files)')
    expect(text).toContain('Verification (the commands actually run and their outcome)')
    expect(text).toContain('How to use')
    expect(text).toContain('Unverified or risks')
    expect(text).toContain('No preamble, tool/plan recap or safety lecture')
    // A long operation that has not failed still owes the user progress.
    expect(text).toContain('still owes the user a sign of life')
    expect(text).toContain('do not sit silent through the whole stretch')
  })

  it('delivers one report per turn and makes anything after it a marked sentence', () => {
    // The reader is shown one answer per turn, so the report itself has to carry
    // the verification outcome and the risks. Anything written afterwards is a
    // marked plain sentence shown with the execution steps: formatting is what
    // turns an addition into a rival conclusion, and a bare sentence is
    // unreadable next to tool output.
    for (const text of [
      prompt(),
      buildSystemPrompt({
        root: 'E:\\work\\acme',
        topLevel: 'src',
        memory: [],
        profile: null,
        plan: null,
        selfUpdate: false,
        analysis: true,
      }),
    ]) {
      expect(text).toContain('Deliver a report once')
      expect(text).toContain('the risk notes belong inside that same report')
      expect(text).toContain('keep it to one or two plain sentences')
      expect(text).toContain('补充：')
      expect(text).toContain('never reopen the result heading')
      expect(text).toContain('shown together with the execution steps')
    }
  })

  it('keeps safety rules as invariants instead of a long rule list', () => {
    const text = prompt()
    expect(text).toContain('Operating invariants')
    expect(text).not.toContain('Operating rules:')
    expect(text).toContain('Never try to work around a denial')
    expect(text).toContain('name the exact step, the boundary')
  })
})

describe('buildSystemPrompt answer shape', () => {
  // 用户反馈「最终回复看不懂、有点乱」，取样近期 6 条回复发现：单段落最长 741
  // 字、表格单元格里塞整句话、四段报告用粗体行。规则必须每轮都在——只在某类
  // 回合注入，其它回合的排版就没人管。
  const base = {
    root: 'E:\\work\\acme',
    topLevel: 'src',
    memory: [],
    profile: null,
    plan: null,
    selfUpdate: false,
  }

  it('carries the readability rules on every kind of turn', () => {
    for (const text of [
      buildSystemPrompt(base),
      buildSystemPrompt({ ...base, analysis: true }),
      buildSystemPrompt({ ...base, continuation: true }),
      buildSystemPrompt({ ...base, approvalMode: 'auto' }),
    ]) {
      expect(text).toContain(ANSWER_SHAPE_TITLE)
      for (const line of ANSWER_SHAPE_LINES) expect(text).toContain(line)
    }
  })

  it('puts the plain conclusion before paths and names the readable shapes', () => {
    const text = buildSystemPrompt(base)
    expect(text).toContain('Open with one plain sentence the reader can act on')
    // 四段报告用粗体行时，屏幕上没有分区可循；标题才是分段手段。
    expect(text).toContain('not as a bold line')
    // 表格单元格塞长句是最实际的那条：近 6 条回复里 5-16 行表格都在装整句。
    expect(text).toContain('keep it under roughly 20 Chinese characters')
    expect(text).toContain('at most four columns')
    // 已经渲染的 mermaid 能力要真的被用上，否则「结构关系」只会写成大段文字。
    expect(text).toContain('fenced')
    expect(text).toContain('mermaid block')
    expect(text).toContain('the chat renders it')
    expect(text).toContain('Never draw a diagram for a single fact')
  })

  it('limits a bullet to one fact so a list does not become dotted prose', () => {
    // 取样里最长的一条清单是 5 项、每项 3 行，读完像一整张带圆点的长文。
    const text = buildSystemPrompt(base)
    expect(text).toContain('A bullet holds one fact on one line')
    expect(text).toContain('a wall of text with dots in it')
  })

  it('forbids invented shorthand and process jargon', () => {
    // 「看不懂」不只来自长段落，也来自自造词：P0/P1、「落点」「收口」这些
    // 项目管治黑话读者要翻译一道才能用。
    const text = buildSystemPrompt(base)
    expect(text).toContain('Speak in the words the reader already uses')
    expect(text).toContain('process jargon')
    expect(text).toContain('P0/P1')
    expect(text).toContain('「落点」')
  })
})

describe('buildSystemPrompt fact-before-command', () => {
  const base = {
    root: 'E:\\work\\acme',
    topLevel: 'src',
    memory: [],
    profile: null,
    plan: null,
    selfUpdate: false,
  }

  it('asks for the fact before a call that depends on it', () => {
    // 相对路径、长等待、按记忆写 oldText 是同一种错：都拿回忆替代了能一步查到的事实。
    const text = buildSystemPrompt(base)
    expect(text).toContain('Get a fact instead of recalling it when the next call depends on it')
    expect(text).toContain('run pwd or ls -d in its own step before a relative path')
    expect(text).toContain('read_file before writing an apply_patch oldText')
  })

  it('limits a chained command to segments this run already proved', () => {
    const text = buildSystemPrompt(base)
    expect(text).toContain('Chain only segments whose assumptions this run already proved')
    expect(text).toContain('hides which assumption broke')
  })
})

describe('temporary file convention', () => {
  const base = {
    root: 'E:\\work\\acme',
    topLevel: 'src/',
    memory: [],
    profile: null,
    plan: null,
    selfUpdate: false,
  }

  it('ships a built-in rule that scratch output goes under tmp/', () => {
    // 内置在系统提示里而不是只写用户级 PILOT.md：新机器、新工作区默认就带。
    const text = buildSystemPrompt(base)
    expect(text).toContain('Temporary files: logs, screenshots and probe output go under the workspace `tmp/` directory')
    expect(text).toContain('never loose in the workspace root or named `.tmp_*`')
    expect(text).toContain('the root holds only real project files')
  })

  it('keeps one-off scripts out of the tmp/ rule and bounds the verification command', () => {
    // 残留排查（2026-12-23）：模型把「one-off scripts 放 tmp/」当成写自检脚本的许可，
    // 验证绕回写 tmp/check-*.mjs。这条规则只说日志/截图/探针。
    // 同日复测：放过「超过几行落一个 tmp/ 文件」后，epic/reserve-ledger 又写了
    // tmp/verify.mjs 并花 12 步改自己的断言（19 步收工，opencode 7 步），所以
    // 自检脚本任何地方都不再允许，验证走仓库自带检查或短内联断言。
    const text = buildSystemPrompt(base)
    const rule = text.split('\n').find((line) => line.startsWith('Temporary files:'))
    expect(rule).toBeDefined()
    expect(rule).not.toContain('one-off scripts')
    expect(rule).not.toContain('goes into a single file under `tmp/`')
    expect(rule).toContain('Test and verification scripts are not temporary files')
    expect(rule).toContain('short inline probe that prints')
  })
})

describe('self-evolution prompt', () => {
  const base = {
    root: 'E:\\work\\acme',
    topLevel: 'src',
    memory: [],
    profile: null,
    plan: null,
    selfUpdate: false,
  }

  it('only asks for propose_self_update when the intent classifier flagged the turn', () => {
    // 意图由 user-intent.ts 的模型判定转入 selfUpdate，这里只锁定提示词侧的开关：
    // 普通任务不能收到「去改进你自己」的指令。
    const plain = buildSystemPrompt(base)
    expect(plain).not.toContain('Self-evolution request')
    expect(plain).not.toContain('propose_self_update')
    expect(plain).not.toContain('Pilot self-diagnosis')

    const asked = buildSystemPrompt({ ...base, selfUpdate: true })
    expect(asked).toContain('Self-evolution request')
    expect(asked).toContain('propose_self_update')
    expect(asked).toContain('Pilot self-diagnosis')
    expect(asked).toContain('request_system_access')
  })

  it('puts the Workspace line at the end so the prompt prefix is stable across checkouts', () => {
    // 同一项目在不同目录的克隆，路径行若在开头会让系统提示前缀在第一个换行处分叉，
    // 评测里首步 cacheHit=0 就是这个原因。路径行移到近因提醒之前，仍在末尾。
    const text = buildSystemPrompt(base)
    const lines = text.split('\n')
    const workspaceAt = lines.findIndex((line) => line.startsWith('Workspace: '))
    expect(workspaceAt).toBeGreaterThan(0)
    expect(workspaceAt).toBeGreaterThan(lines.length - 12)
    expect(lines.slice(0, 5).join('\n')).not.toContain('Workspace: E:\\work\\acme')
    expect(text).toContain('Workspace: E:\\work\\acme')
  })
})

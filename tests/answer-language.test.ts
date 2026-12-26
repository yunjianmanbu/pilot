import { describe, expect, it } from 'vitest'
import { buildExplorePrompt } from '../src/main/agent/explore'
import { answerLanguageLine, buildSystemPrompt } from '../src/main/agent/prompt'
import { buildPrompt as buildSubagentPrompt } from '../src/main/agent/subagent'

/**
 * 用户报的问题是「设置里语言选英文后，回答还是中文」：locale 过去只决定思考
 * 语言，回答语言被写死成「跟随用户提问的语言」，所以英文界面 + 中文提问必然
 * 回中文。这里锁住两条边界：
 *   - 用户在设置里固定了语言（pin）= 明确指令，回答必须跟随它；
 *   - auto（跟随系统）不变，避免英文系统上的中文用户收到英文回答。
 */
function mainPrompt(extra: {
  locale?: 'zh-CN' | 'en'
  localePinned?: boolean
  forceThinkingLocale?: boolean
}): string {
  return buildSystemPrompt({
    root: '/repo',
    topLevel: 'src',
    memory: [],
    profile: null,
    plan: null,
    selfUpdate: false,
    ...extra,
  })
}

describe('answer language follows a pinned app language', () => {
  it('pins English: the answer must be English even for a Chinese request', () => {
    const prompt = mainPrompt({ locale: 'en', localePinned: true })
    expect(prompt).toContain('Answer in English:')
    expect(prompt).toContain('the user pinned the app language to English')
    expect(prompt).toContain('even when the request, the files, the repository or the tool output')
    // 回答语言已锁定；思考语言默认由模型自选（设置里打开「思考强制用界面语言」才下发）。
    expect(prompt).toContain('must be written in English')
    expect(prompt).not.toContain('reasoning/thinking block')
    expect(prompt).not.toContain('Answer in the language the user writes in')
    const forced = mainPrompt({ locale: 'en', localePinned: true, forceThinkingLocale: true })
    expect(forced).toContain('restate it in English')
  })

  it('pins Simplified Chinese the same way', () => {
    const prompt = mainPrompt({ locale: 'zh-CN', localePinned: true })
    expect(prompt).toContain('the user pinned the app language to Simplified Chinese')
    expect(prompt).not.toContain('Answer in the language the user writes in')
  })

  it('auto mode keeps following the language the user writes in', () => {
    const prompt = mainPrompt({ locale: 'en' })
    expect(prompt).toContain('Answer in the language the user writes in')
    expect(prompt).not.toContain('pinned the app language')
  })

  it('an explicit language request in the newest message still wins', () => {
    expect(answerLanguageLine('en', true)).toContain('Only an explicit language request')
    expect(answerLanguageLine('en', true)).toContain('「用中文回答」')
  })

  it('carries the same rule into the subagent and explore prompts', () => {
    const subagent = buildSubagentPrompt('explore', '/repo', 'look', undefined, false, 'en', false, true)
    expect(subagent).toContain('the user pinned the app language to English')
    expect(subagent).not.toContain("Answer in the user's language")

    const explore = buildExplorePrompt('/repo', 'find tests', undefined, 'en', false, true)
    expect(explore).toContain('the user pinned the app language to English')
    expect(explore).not.toContain("Answer in the user's language")
  })

  it('leaves the auto-mode subagent rule untouched', () => {
    const subagent = buildSubagentPrompt('explore', '/repo', 'look', undefined, false, 'en')
    expect(subagent).toContain('Answer in the language the user writes in')
  })
})

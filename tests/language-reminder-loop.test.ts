/**
 * 固定界面语言后，回答语言必须跟着设置走 —— 即使这个会话里已经有几十条中文历史。
 *
 * 只把规则放在 system prompt 里（哪怕末尾再重申一次）没用：实测英文界面 +
 * 中文历史时，模型整段中文作答。这条把「规则紧贴本轮提问」钉在 loop 的发送
 * 路径上，而不是只钉在 prompt 的拼装上。
 */
import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '../src/shared/types'
import {
  runAgentLoop,
  withLanguageReminder,
  type ModelClient,
  type ModelRequest,
} from '../src/main/agent/loop'
import { finalLanguageReminder } from '../src/main/agent/prompt'

const pinnedEnglish = finalLanguageReminder('en', true)

/** 一段中文历史：用户问中文、模型答中文，最后是本轮的中文提问。 */
function chineseHistory(): AgentMessage[] {
  return [
    { role: 'system', content: 'system prompt with the language rule at the end' },
    { role: 'user', content: '这个工作区的根目录叫什么？' },
    { role: 'assistant', content: '这个工作区的根目录叫 manbu-agent-workspace。' },
    { role: 'user', content: '再确认下完整路径' },
  ]
}

describe('pinned answer language is re-stated in the newest user message', () => {
  it('appends the rule to the last user message of the request, not to the transcript', () => {
    const history = chineseHistory()
    const sent = withLanguageReminder(history, pinnedEnglish)

    expect(sent).not.toBe(history)
    // 规则落在本轮的 user 消息里，位置就是模型写答案之前的最后一条。
    expect(sent.at(-1)?.role).toBe('user')
    expect(sent.at(-1)?.content.startsWith('再确认下完整路径')).toBe(true)
    expect(sent.at(-1)?.content.endsWith(pinnedEnglish)).toBe(true)
    // 历史里用户的原话不被改写，其他消息也不复制。
    expect(history.at(-1)?.content).toBe('再确认下完整路径')
    expect(sent[1]).toBe(history[1])
  })

  it('is idempotent: a resumed run does not stack the same rule twice', () => {
    const once = withLanguageReminder(chineseHistory(), pinnedEnglish)
    const twice = withLanguageReminder(once, pinnedEnglish)
    expect(twice).toBe(once)
  })

  it('skips a context summary and lands on the real request instead', () => {
    const history: AgentMessage[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '折叠历史摘要', contextSummary: true },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '继续' },
    ]
    const sent = withLanguageReminder(history, pinnedEnglish)
    expect(sent[1]?.content).toBe('折叠历史摘要')
    expect(sent.at(-1)?.content).toBe(`继续\n\n${pinnedEnglish}`)
  })

  it('leaves the request untouched when no language is pinned and no reminder is given', () => {
    const history = chineseHistory()
    expect(withLanguageReminder(history, undefined)).toBe(history)
    expect(withLanguageReminder(history, '')).toBe(history)
  })

  it('reaches the model call itself through runAgentLoop', async () => {
    const requests: ModelRequest[] = []
    const client: ModelClient = {
      async complete(request: ModelRequest) {
        requests.push(request)
        return {
          content: 'The full path is E:\\code\\agent\\manbu-agent-workspace.',
          toolCalls: [],
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        }
      },
    }
    const history = chineseHistory()
    await runAgentLoop({
      model: client,
      messages: history,
      tools: [],
      languageReminder: pinnedEnglish,
      executeTool: async () => ({ ok: true, output: '', callId: '', name: '' }),
    })

    expect(requests).toHaveLength(1)
    const sent = requests[0]?.messages ?? []
    expect(sent.at(-1)?.role).toBe('user')
    expect(sent.at(-1)?.content).toContain('the reply must be written in English')
    // 落盘的那份历史保持原样：用户的提问没有被追加规则。
    expect(history.at(-1)?.content).toBe('再确认下完整路径')
  })

  it('auto mode with thinking left free sends no reminder at all', () => {
    // 默认（不强制思考语言）时 auto 模式没有要提醒的：回答跟随提问，思考由模型自选。
    expect(finalLanguageReminder('zh-CN', false)).toBe('')
    expect(withLanguageReminder(chineseHistory(), '')).toEqual(chineseHistory())

    // 设置里打开「思考强制用界面语言」后只收紧思考，仍不锁回答语言。
    const forced = finalLanguageReminder('zh-CN', false, true)
    expect(forced).not.toContain('must be written in')
    expect(forced).toContain("this turn's thinking stays in Simplified Chinese")
    const sent = withLanguageReminder(chineseHistory(), forced)
    expect(sent.at(-1)?.content.endsWith(forced)).toBe(true)
  })
})

/**
 * 落库回环 + 回答语言开关：用户在设置里把界面语言固定成英文后，
 *   1. 磁盘上必须真的出现 `"locale": "en"`；
 *   2. 换一个 Store（等价重启）读回来，`uiLocale()` 是 en 且 `localePinned()` 为 true；
 *   3. `answerLanguageLine()` 在这份状态上给出「回答用英文」的规则。
 *
 * 为什么单列一条：locale 过去只决定思考语言，回答语言写死成「跟随用户提问
 * 的语言」，所以英文界面 + 中文提问仍然回中文。这条把两者钉在一起，
 * 也防止将来 `localePinned()` 只读内存、不读重启后的设置。
 */
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let userDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
    // 系统语言固定成中文：只固定「设置里的英文」也能翻转回答语言，
    // 否则这条断言分不清是设置生效还是跟着系统走。
    getLocale: () => 'zh-CN',
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => {
      throw new Error('not available in tests')
    },
    decryptString: () => {
      throw new Error('not available in tests')
    },
  },
}))

import { answerLanguageLine, buildSystemPrompt, finalLanguageReminder } from '../src/main/agent/prompt'
import { Store } from '../src/main/store'

/** 与 runner 的构造参数一致：把 Store 上的语言状态直接喂给系统 prompt。 */
function systemFor(store: Store): string {
  return buildSystemPrompt({
    root: 'E:\\work\\acme',
    topLevel: 'src',
    memory: [],
    profile: null,
    plan: null,
    selfUpdate: false,
    locale: store.uiLocale(),
    localePinned: store.localePinned(),
    forceThinkingLocale: store.thinkingLocaleForced(),
  })
}

const cleanups: string[] = []

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-answer-language-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  await mkdir(userDataDir, { recursive: true })
})

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function restart(): Promise<Store> {
  const store = new Store()
  await store.load()
  return store
}

describe('pinned app language', () => {
  it('auto follows the OS, so a Chinese OS is not pinned', async () => {
    const store = await restart()
    expect(store.uiLocale()).toBe('zh-CN')
    expect(store.localePinned()).toBe(false)
  })

  it('persists the pin and flips the answer language after a restart', async () => {
    const store = await restart()
    await store.updateSettings({ locale: 'en' })

    const disk = await readFile(join(userDataDir, 'pilot-core.json'), 'utf8')
    // 磁盘上是紧凑 JSON（无空格），这里断言真实字节，不只看内存值。
    expect(disk).toContain('"locale":"en"')

    const reopened = await restart()
    expect(reopened.uiLocale()).toBe('en')
    expect(reopened.localePinned()).toBe(true)
    const line = answerLanguageLine(reopened.uiLocale(), reopened.localePinned())
    expect(line).toContain('Answer in English:')
    expect(line).not.toContain('Answer in the language the user writes in')

    // 真实链路：runner 传给 buildSystemPrompt 的就是这两个值，这里断言
    // 最终进模型的那段文字，而不是只看 answerLanguageLine 的返回值。
    const system = systemFor(reopened)
    expect(system).toContain('Answer in English: the user pinned the app language to English')
    expect(system).toContain('Translate the headings into English')
    expect(system).not.toContain('Answer in the language the user writes in')

    // 只写在开头的规则会被中文的项目指令与提问盖过（真实跑过：英文界面 +
    // 中文提问仍回中文），所以末位提醒里必须再说一次回答语言。
    expect(system.trimEnd().endsWith(finalLanguageReminder('en', true))).toBe(true)
    expect(finalLanguageReminder('en', true)).toContain(
      'the reply must be written in English, because that is the language pinned in Settings',
    )
  })

  it('going back to auto drops the pin', async () => {
    const store = await restart()
    await store.updateSettings({ locale: 'en' })
    await store.updateSettings({ locale: 'auto' })
    const reopened = await restart()
    expect(reopened.localePinned()).toBe(false)
    expect(answerLanguageLine(reopened.uiLocale(), reopened.localePinned())).toContain(
      'Answer in the language the user writes in',
    )
    // 自动模式下回答仍跟随提问语言；思考语言默认由模型自选，不下发规则。
    const system = systemFor(reopened)
    expect(system).not.toContain('the user pinned the app language')
    expect(system).not.toContain('Thinking is different')
    expect(reopened.thinkingLocaleForced()).toBe(false)
    // 没固定语言且不强制思考时，末位提醒整条为空（不把任何语言锁死）。
    expect(finalLanguageReminder('zh-CN', false)).toBe('')
  })

  it('forces the thinking language only when both 「思考强制用界面语言」 and 「显示思考」 are on', async () => {
    const store = await restart()
    await store.updateSettings({ forceThinkingLocale: true })
    // 显示思考默认关：思考不可见，语言看不见，走最优策略不强制。
    expect(store.thinkingLocaleForced()).toBe(false)

    await store.updateSettings({ showReasoning: true })
    expect(store.thinkingLocaleForced()).toBe(true)
    const system = systemFor(store)
    expect(system).toContain('Thinking is different')
    expect(system).toContain(
      'Write every reasoning/thinking block in Simplified Chinese',
    )

    // 关掉显示思考后强制立即失效。
    await store.updateSettings({ showReasoning: false })
    expect(store.thinkingLocaleForced()).toBe(false)
    expect(systemFor(store)).not.toContain('reasoning/thinking block')

    // 再开回显示思考并关掉强制：回到模型自选。
    await store.updateSettings({ showReasoning: true, forceThinkingLocale: false })
    expect(store.thinkingLocaleForced()).toBe(false)
    expect(systemFor(store)).not.toContain('reasoning/thinking block')
  })
})

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  addProfileFact,
  emptyUserProfile,
  extractStatedPreferences,
  formatUsageLine,
  mergeProfileFacts,
  normalizeUserProfile,
  profileFactKey,
  promptLanguage,
  rankProfileFacts,
  recordUsage,
  removeProfileFact,
  userProfilePromptLines,
  USER_PROFILE_INJECT_LIMIT,
  USER_PROFILE_PROMPT_MAX_CHARS,
  USER_PROFILE_STORE_LIMIT,
  type UserProfile,
} from '../src/shared/user-profile'
import { UserProfileStore, userProfileService } from '../src/main/user-profile-service'

const NOW = '2026-01-02T03:04:05.000Z'

function candidates(text: string) {
  return extractStatedPreferences(text)
}

describe('extractStatedPreferences', () => {
  it('records a lasting language preference', () => {
    expect(candidates('以后都用中文回答，谢谢')).toEqual([
      { kind: 'language', content: '用中文回答', evidence: '以后都用中文回答，谢谢' },
    ])
  })

  it('records an English preference written in English', () => {
    expect(candidates('From now on, reply in English please')).toContainEqual(
      expect.objectContaining({ kind: 'language', content: '用英文回答' }),
    )
  })

  it('records how the user wants to be addressed', () => {
    expect(candidates('叫我老王就行')).toContainEqual(
      expect.objectContaining({ kind: 'identity', content: '称呼用户为「老王」' }),
    )
  })

  it('keeps a standing boundary when it is marked as lasting', () => {
    const found = candidates('以后不要自动提交代码，每次改完先让我看一下')
    expect(found.map((item) => item.kind)).toContain('boundary')
    expect(found.map((item) => item.content)).toContain('以后不要自动提交代码，每次改完先让我看一下')
  })

  it('does not learn from a one-off instruction', () => {
    expect(candidates('帮我改成两列，这个邮件模板')).toEqual([])
    expect(candidates('不要删除 package.json')).toEqual([])
  })

  it('does not turn a question into a preference', () => {
    expect(candidates('以后都要跑测试吗？')).toEqual([])
  })

  it('records a stack the user actually uses', () => {
    expect(candidates('我平时用 pnpm 管依赖')).toContainEqual(
      expect.objectContaining({ kind: 'stack', content: '我平时用 pnpm 管依赖' }),
    )
    expect(candidates('我平时用 excel 记一下')).toEqual([])
  })

  it('never stores anything that looks like a credential', () => {
    expect(candidates('以后都用这个 token: sk-abcdefghijklmnop 调用')).toEqual([])
  })

  it('splits sentences so one message can yield several facts', () => {
    const found = candidates('以后都用中文回答。每次都要先写测试。')
    expect(found.map((item) => item.kind)).toEqual(['language', 'workflow'])
  })

  it('splits a list of preferences joined by 并且 into one fact each', () => {
    const found = candidates('以后回答都用中文，并且先给结论')
    expect(found.map((item) => item.kind)).toEqual(['language', 'style'])
    expect(found.map((item) => item.content)).toEqual(['用中文回答', '先给结论'])
    // 证据仍指向整句，事后能看出它是从哪句话里读出来的。
    expect(found.every((item) => item.evidence === '以后回答都用中文，并且先给结论')).toBe(true)
  })

  it('keeps a comma-joined boundary intact instead of splitting it', () => {
    const found = candidates('以后不要自动提交代码，每次改完先让我看一下')
    expect(found).toHaveLength(1)
    expect(found[0]?.kind).toBe('boundary')
  })

  it('does not read a bare language word as a lasting preference', () => {
    expect(candidates('这个报告用中文')).toEqual([])
  })
})

describe('mergeProfileFacts', () => {
  function idFactory() {
    let n = 0
    return () => `id-${++n}`
  }

  it('adds a fact and counts repeated statements', () => {
    const first = mergeProfileFacts(
      emptyUserProfile(),
      [{ kind: 'language', content: '用中文回答', evidence: '以后都用中文回答' }],
      NOW,
      idFactory(),
    )
    expect(first.added).toHaveLength(1)
    expect(first.profile.facts[0]?.hits).toBe(1)

    const second = mergeProfileFacts(
      first.profile,
      [{ kind: 'language', content: '用中文回答。', evidence: '以后都用中文回答。' }],
      NOW,
      idFactory(),
    )
    expect(second.added).toHaveLength(0)
    expect(second.raised).toHaveLength(1)
    expect(second.profile.facts[0]?.hits).toBe(2)
  })

  it('keeps the same wording once per kind', () => {
    const merged = mergeProfileFacts(
      emptyUserProfile(),
      [
        { kind: 'style', content: '回答简短', evidence: '回答简短' },
        { kind: 'style', content: '回答  简短。', evidence: '回答简短。' },
      ],
      NOW,
      idFactory(),
    )
    expect(merged.profile.facts).toHaveLength(1)
  })

  it('caps the store and drops the least used facts first', () => {
    const facts = Array.from({ length: USER_PROFILE_STORE_LIMIT }, (_, index) => ({
      id: `f-${index}`,
      kind: 'goal' as const,
      content: `偏好 ${index}`,
      source: 'stated' as const,
      hits: index === 0 ? 9 : 1,
      createdAt: NOW,
      updatedAt: NOW,
    }))
    const profile: UserProfile = { ...emptyUserProfile(), facts }
    const merged = mergeProfileFacts(
      profile,
      [{ kind: 'boundary', content: '以后不要自动提交', evidence: '以后不要自动提交' }],
      NOW,
      idFactory(),
    )
    expect(merged.profile.facts).toHaveLength(USER_PROFILE_STORE_LIMIT)
    // 边界类排在最前，且被淘汰的是最旧的普通条目，不是高命中的那条。
    expect(merged.profile.facts[0]?.kind).toBe('boundary')
    expect(merged.profile.facts.some((fact) => fact.id === 'f-0')).toBe(true)
  })

  it('removes by id', () => {
    const merged = mergeProfileFacts(
      emptyUserProfile(),
      [{ kind: 'style', content: '回答简短', evidence: '回答简短' }],
      NOW,
      idFactory(),
    )
    const removed = removeProfileFact(merged.profile, merged.profile.facts[0]!.id, NOW)
    expect(removed.facts).toEqual([])
  })

  it('adds a manual fact with the same de-duplication', () => {
    const first = addProfileFact(
      emptyUserProfile(),
      { kind: 'workflow', content: '先给方案再动手', source: 'manual' },
      NOW,
      idFactory(),
    )
    expect(first.existing).toBe(false)
    const second = addProfileFact(
      first.profile,
      { kind: 'workflow', content: '先给方案再动手。', source: 'manual' },
      NOW,
      idFactory(),
    )
    expect(second.existing).toBe(true)
    expect(second.profile.facts).toHaveLength(1)
  })

  it('rejects a too short content instead of storing noise', () => {
    const result = addProfileFact(
      emptyUserProfile(),
      { kind: 'goal', content: '嗯', source: 'manual' },
      NOW,
      idFactory(),
    )
    expect(result.fact).toBeNull()
    expect(result.profile.facts).toEqual([])
  })
})

describe('normalizeUserProfile', () => {
  it('returns an empty profile for garbage', () => {
    expect(normalizeUserProfile(null)).toEqual(emptyUserProfile())
    expect(normalizeUserProfile('nope')).toEqual(emptyUserProfile())
    expect(normalizeUserProfile({ facts: 'nope' }).facts).toEqual([])
  })

  it('drops entries with unknown kinds and deduplicates', () => {
    const profile = normalizeUserProfile({
      enabled: false,
      facts: [
        { id: 'a', kind: 'language', content: '用中文回答' },
        { id: 'b', kind: 'language', content: '用中文回答。' },
        { id: 'c', kind: 'unknown-kind', content: '某条偏好' },
        { id: 'd', kind: 'style', content: 'x' },
      ],
    })
    expect(profile.enabled).toBe(false)
    expect(profile.facts).toHaveLength(1)
    expect(profile.facts[0]?.content).toBe('用中文回答')
  })

  it('counts usage maps defensively', () => {
    const profile = normalizeUserProfile({
      usage: { runs: 3, workspaces: { demo: 2, broken: -1, '': 5 }, prompts: { zh: 2 } },
    })
    expect(profile.usage.runs).toBe(3)
    expect(profile.usage.workspaces).toEqual({ demo: 2 })
    expect(profile.usage.prompts).toEqual({ zh: 2, en: 0 })
  })
})

describe('usage accounting', () => {
  it('detects the prompt language by CJK ratio', () => {
    expect(promptLanguage('帮我修一下这个 bug')).toBe('zh')
    expect(promptLanguage('fix this bug please')).toBe('en')
    expect(promptLanguage('')).toBe('en')
  })

  it('accumulates runs, workspaces, steps and language', () => {
    let usage = emptyUserProfile().usage
    usage = recordUsage(usage, { workspace: 'demo', prompt: '帮我改一下', steps: 4, toolCalls: 7, newSession: true }, NOW)
    usage = recordUsage(usage, { workspace: 'demo', prompt: 'fix it', steps: 6, toolCalls: 3, newSession: false }, NOW)
    expect(usage.runs).toBe(2)
    expect(usage.sessions).toBe(1)
    expect(usage.workspaces).toEqual({ demo: 2 })
    expect(usage.prompts).toEqual({ zh: 1, en: 1 })
    expect(usage.steps).toBe(10)
    expect(usage.toolCalls).toBe(10)
  })

  it('summarises the habit line without inventing numbers', () => {
    expect(formatUsageLine(emptyUserProfile().usage)).toBe('')
    const usage = recordUsage(
      emptyUserProfile().usage,
      { workspace: 'demo', prompt: '帮我改一下', steps: 4, toolCalls: 7, newSession: true },
      NOW,
    )
    expect(formatUsageLine(usage)).toBe(
      '1 run; 1 session; 1 workspace: demo (1); 100% of prompts in Chinese; about 4 steps per run',
    )
  })
})

describe('userProfilePromptLines', () => {
  it('injects nothing when the profile is empty', () => {
    expect(userProfilePromptLines(emptyUserProfile())).toEqual([])
    expect(userProfilePromptLines(null)).toEqual([])
  })

  it('injects nothing when disabled', () => {
    const profile = mergeProfileFacts(
      emptyUserProfile(),
      [{ kind: 'language', content: '用中文回答', evidence: '以后都用中文回答' }],
      NOW,
      () => 'id-1',
    ).profile
    expect(userProfilePromptLines({ ...profile, enabled: false })).toEqual([])
    expect(userProfilePromptLines(profile).join('\n')).toContain('用中文回答')
  })

  it('marks repeated facts and orders boundaries first', () => {
    const profile: UserProfile = {
      ...emptyUserProfile(),
      facts: [
        { id: 'a', kind: 'goal', content: '想做自动化', source: 'stated', hits: 5, createdAt: NOW, updatedAt: NOW },
        { id: 'b', kind: 'boundary', content: '不要自动提交', source: 'stated', hits: 1, createdAt: NOW, updatedAt: NOW },
      ],
    }
    const lines = userProfilePromptLines(profile)
    const boundary = lines.findIndex((line) => line.includes('不要自动提交'))
    const goal = lines.findIndex((line) => line.includes('想做自动化'))
    expect(boundary).toBeGreaterThan(-1)
    expect(boundary).toBeLessThan(goal)
    expect(lines.join('\n')).toContain('[goal ×5]')
  })

  it('stays inside the prompt budget', () => {
    const facts = Array.from({ length: 40 }, (_, index) => ({
      id: `f-${index}`,
      kind: 'style' as const,
      content: `偏好条目 ${index} ${'很长的描述'.repeat(6)}`,
      source: 'stated' as const,
      hits: 1,
      createdAt: NOW,
      updatedAt: NOW,
    }))
    const lines = userProfilePromptLines({ ...emptyUserProfile(), facts })
    const injected = lines.filter((line) => line.startsWith('- ['))
    expect(injected.length).toBeLessThanOrEqual(USER_PROFILE_INJECT_LIMIT)
    expect(lines.join('\n').length).toBeLessThanOrEqual(USER_PROFILE_PROMPT_MAX_CHARS + 400)
  })

  it('ranks by kind, then hits, then recency', () => {
    const facts = [
      { id: 'a', kind: 'stack' as const, content: 'a', source: 'stated' as const, hits: 3, createdAt: NOW, updatedAt: NOW },
      { id: 'b', kind: 'boundary' as const, content: 'b', source: 'stated' as const, hits: 1, createdAt: NOW, updatedAt: NOW },
      { id: 'c', kind: 'boundary' as const, content: 'c', source: 'stated' as const, hits: 2, createdAt: NOW, updatedAt: NOW },
    ]
    expect(rankProfileFacts(facts).map((fact) => fact.id)).toEqual(['c', 'b', 'a'])
  })

  it('builds a stable key that ignores punctuation and case', () => {
    expect(profileFactKey('language', '用中文回答')).toBe(profileFactKey('language', '用中文回答。'))
    expect(profileFactKey('stack', 'Use PNPM')).toBe(profileFactKey('stack', 'use pnpm'))
    expect(profileFactKey('style', '简短')).not.toBe(profileFactKey('language', '简短'))
  })
})

describe('UserProfileStore', () => {
  const dirs: string[] = []

  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'pilot-profile-'))
    dirs.push(dir)
    return dir
  }

  it('persists a learned preference and reads it back', async () => {
    const dir = await tempDir()
    const store = new UserProfileStore(dir)
    const learned = await store.learnFromPrompt('以后都用中文回答。每次都要先写测试。')
    expect(learned.added.map((fact) => fact.kind)).toEqual(['language', 'workflow'])
    const view = await new UserProfileStore(dir).view()
    expect(view.enabled).toBe(true)
    expect(view.facts.map((fact) => fact.content)).toContain('用中文回答')
    expect(view.updatedAt).not.toBe('')
  })

  it('does not write a file when nothing was learned', async () => {
    const dir = await tempDir()
    const store = new UserProfileStore(dir)
    const learned = await store.learnFromPrompt('帮我看看这个报错')
    expect(learned.added).toEqual([])
    await expect(store.view()).resolves.toEqual(emptyUserProfile())
  })

  it('stops learning and counting when disabled', async () => {
    const dir = await tempDir()
    const store = new UserProfileStore(dir)
    await store.setEnabled(false)
    const learned = await store.learnFromPrompt('以后都用中文回答')
    expect(learned.added).toEqual([])
    await store.recordRun({ workspace: 'demo', prompt: '帮我改', steps: 2, toolCalls: 1, newSession: true })
    const view = await store.view()
    expect(view.facts).toEqual([])
    expect(view.usage.runs).toBe(0)
  })

  it('adds, clears and removes facts through the same queue', async () => {
    const dir = await tempDir()
    const store = new UserProfileStore(dir)
    const added = await store.addFact({ kind: 'workflow', content: '先给方案再动手', source: 'manual' })
    expect(added.fact).not.toBeNull()
    expect((await store.view()).facts).toHaveLength(1)
    await store.removeFact(added.fact!.id)
    expect((await store.view()).facts).toHaveLength(0)
    await store.addFact({ kind: 'style', content: '回答简短', source: 'manual' })
    await store.clearFacts()
    expect((await store.view()).facts).toEqual([])
  })

  it('survives a corrupted file', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'user-profile.json'), '{ not json', 'utf8')
    const store = new UserProfileStore(dir)
    expect(await store.view()).toEqual(emptyUserProfile())
    const learned = await store.learnFromPrompt('以后都用中文回答')
    expect(learned.added).toHaveLength(1)
  })

  it('reuses one instance per userData directory', () => {
    expect(userProfileService('C:/tmp/a')).toBe(userProfileService('C:/tmp/a'))
    expect(userProfileService('C:/tmp/a')).not.toBe(userProfileService('C:/tmp/b'))
  })
})

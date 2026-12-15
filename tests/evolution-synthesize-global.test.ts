import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

let userDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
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

import { EvolutionService } from '../src/main/agent/evolution'
import { Store } from '../src/main/store'
import type { ModelClient, ModelResponse } from '../src/main/agent/loop'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

type ModelRequest = Parameters<ModelClient['complete']>[0]

function fakeClient(replies: string[]): ModelClient & { requests: ModelRequest[] } {
  let index = 0
  const client = {
    requests: [] as ModelRequest[],
    async complete(request: ModelRequest): Promise<ModelResponse> {
      client.requests.push(request)
      const content = replies[Math.min(index, replies.length - 1)] ?? '{}'
      index += 1
      return {
        content,
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      }
    },
  }
  return client
}

const promptOf = (request: ModelRequest): string =>
  request.messages.map((message) => String(message.content)).join('\n')

/** 第一段：逐区读运行记录后的分析。 */
const ANALYSIS = JSON.stringify({
  workspaces: [
    {
      workspace: 'alpha',
      version: 1,
      findings: ['Two runs ended at the step cap before any check was run.'],
      gaps: ['Only two recorded runs under this profile.'],
    },
    { workspace: 'beta', version: 1, findings: ['The failing test was written first.'], gaps: [] },
  ],
  crossWorkspaceSignals: [
    {
      signal: 'A change reported done without running the narrowest check failed twice.',
      workspaces: ['alpha', 'beta'],
      why: 'Both projects show the same failure right before the final report.',
    },
  ],
  singleProjectOnly: [
    {
      signal: 'Run the alpha-api suite before committing.',
      workspace: 'alpha',
      why: 'Only alpha has that suite.',
    },
  ],
  notes: 'Two workspaces, a few runs each: enough to see a repeated failure, not enough to rank causes.',
})

/** 第二段：反思，只保留跨项目成立的信号。 */
const REFLECTION = JSON.stringify({
  kept: [
    {
      signal: 'A change reported done without running the narrowest check failed twice.',
      workspaces: ['alpha', 'beta'],
      confidence: 'high',
      why: 'Both workspaces show it in the run records.',
    },
  ],
  dropped: [
    { signal: 'Run the alpha-api suite before committing.', why: 'Only one project has that suite.' },
  ],
  evidenceGaps: ['No runs under a profile that already contained the new rule.'],
  reflection:
    'The repeated failure is visible in both projects, but the sample is small, so I refused to conclude anything about step budgets.',
})

/** 第三段：只按反思保留下来的信号成文，并附规则来源。 */
const REPLY = JSON.stringify({
  promptAddendum:
    'After any code change, run the narrowest check that proves it before reporting done.',
  rationale:
    'Both workspaces converged on verifying a change instead of claiming success from memory.',
  ruleSources: [
    {
      rule: 'Run the narrowest check that proves a change before reporting done.',
      workspaces: ['alpha', 'beta'],
      confidence: 'high',
    },
  ],
  maxSteps: 160,
})

async function setup(): Promise<{ store: Store; paths: string[]; profileIds: string[] }> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-evolution-synthesize-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  const store = new Store()
  await store.load()
  const paths: string[] = []
  for (const name of ['alpha', 'beta']) {
    const path = join(root, name)
    await mkdir(path, { recursive: true })
    const workspace = await store.addWorkspace(path)
    paths.push(workspace.path)
  }
  const profileIds: string[] = []
  const addenda = [
    'Run the project test suite before committing in the alpha-api repository.',
    'Write the failing test first, then make it pass before answering.',
  ]
  for (let index = 0; index < paths.length; index += 1) {
    const draft = await store.createProfileDraft(paths[index]!, {
      promptAddendum: addenda[index]!,
      rationale: `Observed in project ${index + 1}.`,
      source: 'self',
    })
    await store.activateProfile(paths[index]!, draft.id)
    profileIds.push(draft.id)
  }
  return { store, paths, profileIds }
}

describe('synthesizeGlobal', () => {
  it('merges the active profiles of several workspaces into one draft', async () => {
    const { store, paths } = await setup()
    const model = fakeClient([ANALYSIS, REFLECTION, REPLY])
    const service = new EvolutionService(
      store,
      () => model,
      () => 'test-model',
    )

    const draft = await service.synthesizeGlobal(paths)

    // Three separate calls: analysis, reflection, then the rules plus the report.
    expect(model.requests).toHaveLength(3)
    const analysisPrompt = promptOf(model.requests[0]!)
    // Every source workspace must reach the model, not only the first one.
    expect(analysisPrompt).toContain('alpha-api repository')
    expect(analysisPrompt).toContain('Write the failing test first')
    expect(analysisPrompt).toContain('Workspaces analysed: 2')
    expect(analysisPrompt).toContain('Aggregate across all workspaces:')
    // The reflection step sees the first step's analysis, not a fresh prompt.
    expect(promptOf(model.requests[1]!)).toContain('Analysis to review:')
    // The writing step sees only what the reflection kept.
    const articlePrompt = promptOf(model.requests[2]!)
    expect(articlePrompt).toContain('Signals that survived reflection')
    expect(articlePrompt).toContain('Signals dropped as single-project noise')
    expect(articlePrompt).toContain('running the narrowest check failed twice')

    expect(draft.report?.kept).toHaveLength(1)
    expect(draft.report?.kept[0]?.confidence).toBe('high')
    expect(draft.report?.dropped[0]?.signal).toContain('alpha-api')
    expect(draft.report?.ruleSources).toHaveLength(1)
    expect(draft.report?.evidenceGaps).toHaveLength(1)
    expect(draft.report?.reflection).toContain('refused to conclude')
    expect(draft.report?.coverage.workspaces).toBe(2)
    expect(draft.report?.model).toBe('test-model')

    expect(draft.scope).toBe('global')
    expect(draft.source).toBe('synthesized')
    expect(draft.status).toBe('draft')
    expect(draft.promptAddendum).toContain('narrowest check')
    expect(draft.strategy.maxSteps).toBe(160)
    // Nothing is enabled by the synthesis itself.
    expect(store.activeGlobalProfile()).toBeNull()
    expect(store.globalProfiles().map((profile) => profile.id)).toContain(draft.id)
  })

  it('keeps the synthesized source and its report after a reload', async () => {
    const { store, paths } = await setup()
    const model = fakeClient([ANALYSIS, REFLECTION, REPLY])
    const service = new EvolutionService(
      store,
      () => model,
      () => 'test-model',
    )
    const draft = await service.synthesizeGlobal(paths)

    const reloaded = new Store()
    await reloaded.load()
    const stored = reloaded.globalProfiles().find((profile) => profile.id === draft.id)
    expect(stored?.source).toBe('synthesized')
    expect(stored?.status).toBe('draft')
    // The report must survive the read-side whitelist, or the card is empty after a restart.
    expect(stored?.report?.kept[0]?.confidence).toBe('high')
    expect(stored?.report?.reflection).toContain('refused to conclude')
    expect(stored?.report?.coverage.workspaces).toBe(2)
    expect(reloaded.activeGlobalProfile()).toBeNull()
  })

  it('rejects an empty source list', async () => {
    const { store } = await setup()
    const service = new EvolutionService(
      store,
      () => fakeClient([REPLY]),
      () => 'test-model',
    )

    await expect(service.synthesizeGlobal([])).rejects.toThrow('请至少选择一个工作区')
  })

  it('rejects sources that have no active profile', async () => {
    const { store } = await setup()
    const root = await mkdtemp(join(tmpdir(), 'pilot-evolution-synthesize-empty-'))
    cleanups.push(root)
    const emptyPath = join(root, 'quiet')
    await mkdir(emptyPath, { recursive: true })
    const quiet = await store.addWorkspace(emptyPath)
    await store.createProfileDraft(quiet.path, {
      promptAddendum: 'Never enabled, so it must not become a source.',
      rationale: 'Draft only.',
      source: 'self',
    })
    const model = fakeClient([REPLY])
    const service = new EvolutionService(
      store,
      () => model,
      () => 'test-model',
    )

    await expect(service.synthesizeGlobal([quiet.path])).rejects.toThrow('没有已启用的运行规则')
    expect(model.requests).toHaveLength(0)
  })

  it('rejects an unparsable analysis before writing anything', async () => {
    const { store, paths } = await setup()
    const model = fakeClient(['I cannot help with that.'])
    const service = new EvolutionService(
      store,
      () => model,
      () => 'test-model',
    )

    await expect(service.synthesizeGlobal(paths)).rejects.toThrow('没有返回可解析的工作区分析')
    expect(model.requests).toHaveLength(1)
    expect(store.globalProfiles()).toHaveLength(0)
  })

  it('rejects an unparsable proposal after the analysis and reflection ran', async () => {
    const { store, paths } = await setup()
    const service = new EvolutionService(
      store,
      () => fakeClient([ANALYSIS, REFLECTION, 'I cannot help with that.']),
      () => 'test-model',
    )

    await expect(service.synthesizeGlobal(paths)).rejects.toThrow('没有返回可解析的全局提案')
    expect(store.globalProfiles()).toHaveLength(0)
  })
})

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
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

import { Store } from '../src/main/store'
import { resourceSaveInputs } from '../src/renderer/src/components/ModelPanel'

/**
 * 「每张卡片自己保存」的落盘语义。
 *
 * 页顶的统一保存按钮已经去掉，卡片保存提交的是「这一张的草稿 + 其余卡片的已
 * 落盘值」——因为主进程的 applyModelResources 是整体替换语义。这里用真实的
 * Store 走一遍：写盘 → 断言磁盘字节 → 新建 Store 冷启动读回（AGENTS.md 第 8
 * 条：只改界面、只改内存都不算数）。
 */
const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function setup(): Promise<{ store: Store; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-model-card-save-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  await mkdir(userDataDir, { recursive: true })
  const store = new Store()
  await store.load()
  return { store, root }
}

function draftOf(resource: {
  id: string
  label: string
  baseUrl: string
  model: string
  tag: string
  enabled: boolean
  hasKey: boolean
  keyHint: string
  autoRefreshBalance: boolean
}) {
  return {
    ...resource,
    apiKey: '',
    clearKey: false,
    autoRefreshBalance: resource.autoRefreshBalance !== false,
  }
}

describe('单张卡片保存落盘', () => {
  it('只提交这一张的改动，其余卡片保持盘上的值', async () => {
    const { store, root } = await setup()
    await store.updateSettings({
      modelResources: [
        {
          // id 必须满足 resourceId 的 /^[\w-]{6,40}$/，否则主进程会重新生成 uuid，
          // 后续按 id 断言就落空了。
          id: 'res-main',
          label: '主模型',
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-chat',
          tag: '个人',
          enabled: true,
          apiKey: 'sk-primary',
        },
        {
          id: 'res-backup',
          label: '备用',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet',
          tag: '公司A',
          enabled: true,
          apiKey: 'sk-backup',
        },
      ],
    })
    const view = store.settingsView()
    // 界面上的草稿：两张卡片，只改了 r2 的标签，其余不动。
    const drafts = view.modelResources.map((resource) => {
      const draft = draftOf(resource)
      return draft.id === 'res-backup' ? { ...draft, label: '备用-改过' } : draft
    })

    await store.updateSettings({
      modelResources: resourceSaveInputs(drafts, new Set(['res-backup']), view.modelResources),
    })

    const raw = await readFile(join(root, 'user-data', 'pilot-core.json'), 'utf8')
    expect(raw).toContain('备用-改过')
    expect(raw).toContain('主模型')

    const reloaded = new Store()
    await reloaded.load()
    const resources = reloaded.settingsView().modelResources
    expect(resources.map((resource) => [resource.id, resource.label])).toEqual([
      ['res-main', '主模型'],
      ['res-backup', '备用-改过'],
    ])
    // 没有提交的那张：地址、标签、启用状态与密钥标记都不能被抹掉。
    const kept = resources[0]!
    expect(kept.baseUrl).toBe('https://api.deepseek.com')
    expect(kept.model).toBe('deepseek-chat')
    expect(kept.tag).toBe('个人')
    expect(kept.enabled).toBe(true)
    expect(kept.hasKey).toBe(true)
  })

  it('新加但没保存的卡片不会把整份列表写成非法', async () => {
    const { store } = await setup()
    await store.updateSettings({
      modelResources: [
        {
          id: 'res-main',
          label: '主模型',
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-chat',
          enabled: true,
        },
      ],
    })
    const view = store.settingsView()
    const drafts = [
      draftOf(view.modelResources[0]!),
      // 刚点「添加模型」还没填的空卡片。
      {
        id: 'draft-empty',
        label: '',
        baseUrl: '',
        model: '',
        tag: '',
        enabled: true,
        hasKey: false,
        keyHint: '',
        apiKey: '',
        clearKey: false,
      },
    ]
    const inputs = resourceSaveInputs(
      drafts,
      new Set([view.modelResources[0]!.id]),
      view.modelResources,
    )
    await store.updateSettings({ modelResources: inputs })
    expect(store.settingsView().modelResources.map((resource) => resource.id)).toEqual([
      'res-main',
    ])
  })

  it('新卡片自己保存时落盘，已存卡片上没保存的编辑不被写进去', async () => {
    const { store, root } = await setup()
    await store.updateSettings({
      modelResources: [
        {
          id: 'res-main',
          label: '主模型',
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-chat',
          enabled: true,
        },
      ],
    })
    const view = store.settingsView()
    const existing = draftOf(view.modelResources[0]!)
    // 已存卡片上有一次没点保存的改名，新卡片则是刚填好的草稿。
    const newDraft = {
      id: '5f2c1d3e-0000-4000-8000-000000000001',
      label: '新模型',
      baseUrl: 'https://api.moonshot.cn/v1',
      model: 'kimi-k2',
      tag: '',
      enabled: true,
      hasKey: false,
      keyHint: '',
      apiKey: 'sk-new',
      clearKey: false,
      autoRefreshBalance: true,
    }
    const inputs = resourceSaveInputs(
      [{ ...existing, label: '没保存的改名' }, newDraft],
      new Set([newDraft.id]),
      view.modelResources,
    )
    await store.updateSettings({ modelResources: inputs })

    const reloaded = new Store()
    await reloaded.load()
    const resources = reloaded.settingsView().modelResources
    expect(resources.map((resource) => [resource.id, resource.label])).toEqual([
      ['res-main', '主模型'],
      [newDraft.id, '新模型'],
    ])
    expect(resources[1]!.hasKey).toBe(true)
    const raw = await readFile(join(root, 'user-data', 'pilot-core.json'), 'utf8')
    expect(raw).toContain('kimi-k2')
    expect(raw).not.toContain('没保存的改名')
  })

  it('每张卡片的自动刷新余额开关：写 false 落盘，重启读回仍是 false', async () => {
    const { store, root } = await setup()
    await store.updateSettings({
      modelResources: [
        {
          id: 'res-main',
          label: '主模型',
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-chat',
          tag: '个人',
          enabled: true,
          apiKey: 'sk-primary',
        },
        {
          id: 'res-quiet',
          label: '不查余额',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet',
          tag: '公司A',
          enabled: true,
          apiKey: 'sk-quiet',
          autoRefreshBalance: false,
        },
      ],
    })

    const raw = await readFile(join(root, 'user-data', 'pilot-core.json'), 'utf8')
    expect(raw).toContain('"autoRefreshBalance":false')

    const reloaded = new Store()
    await reloaded.load()
    const resources = reloaded.settingsView().modelResources
    expect(resources.find((item) => item.id === 'res-main')?.autoRefreshBalance).toBe(true)
    expect(resources.find((item) => item.id === 'res-quiet')?.autoRefreshBalance).toBe(false)

    // 之后只改这张卡片的名字、不传开关字段：盘上的 false 不能被重置回开。
    const view = reloaded.settingsView()
    const inputs = resourceSaveInputs(
      view.modelResources.map((item) => {
        const draft = draftOf(item)
        return item.id === 'res-quiet' ? { ...draft, label: '不查余额-改名' } : draft
      }),
      new Set(['res-quiet']),
      view.modelResources,
    )
    for (const input of inputs) delete input.autoRefreshBalance
    await reloaded.updateSettings({ modelResources: inputs })

    const again = new Store()
    await again.load()
    expect(
      again.settingsView().modelResources.find((item) => item.id === 'res-quiet')?.autoRefreshBalance,
    ).toBe(false)
  })
})

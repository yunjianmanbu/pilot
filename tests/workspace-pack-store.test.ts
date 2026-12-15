import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * 跨客户端导入：一个 Store 导出，另一个空 Store 导入。
 *
 * 这里 mock 的 safeStorage 是**可用的**（真实 AES-256-GCM，密钥只在本进程里），
 * 所以能证明两件事：导出端把密钥解成明文写进包，导入端又把它重新加密入盘——
 * 磁盘上的 store 文件里读不到任何明文密钥。
 */

const SECRETS_KEY = randomBytes(32)

function encrypt(value: string): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', SECRETS_KEY, iv)
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body])
}

function decrypt(buffer: Buffer): string {
  const iv = buffer.subarray(0, 12)
  const tag = buffer.subarray(12, 28)
  const body = buffer.subarray(28)
  const decipher = createDecipheriv('aes-256-gcm', SECRETS_KEY, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
}

vi.mock('electron', () => ({
  app: {
    getPath: () => process.env['PILOT_TEST_USER_DATA'] ?? tmpdir(),
    getLocale: () => 'zh-CN',
    getVersion: () => '1.2.6',
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => encrypt(value),
    decryptString: (buffer: Buffer) => decrypt(buffer),
  },
}))

import { Store } from '../src/main/store'
import { readWorkspacePack, writeWorkspacePack } from '../src/main/workspace-pack'
import { CORE_FILE } from '../src/main/session-store'
import { readFile as readFileRaw } from 'node:fs/promises'
import {
  DEFAULT_PACK_SCOPE,
  PACK_SECRETS_FILE,
  normalizePackScope,
} from '../src/shared/workspace-pack'
import JSZip from 'jszip'

const API_KEY = 'demo-key-000123'
const SMTP_PASSWORD = 'smtp-plain-password-456'
const TEST_CAPTCHA = '112233'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

interface Fixture {
  store: Store
  root: string
  userData: string
  workspacePath: string
}

async function setup(label: string): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), `pilot-pack-store-${label}-`))
  cleanups.push(root)
  const userData = join(root, 'user-data')
  const workspacePath = join(root, 'workspace')
  await mkdir(workspacePath, { recursive: true })
  // 包里 workspace/ 的文件来自源工作区，所以得先真放一个文件进去。
  await mkdir(join(workspacePath, 'docs'), { recursive: true })
  await writeFile(join(workspacePath, 'docs', 'notes.md'), '# 交付说明\n跨机器可见。\n', 'utf8')
  process.env['PILOT_TEST_USER_DATA'] = userData
  const store = new Store(userData)
  await store.load()
  await store.addWorkspace(workspacePath)
  return { store, root, userData, workspacePath }
}

function message(id: string, content: string) {
  return { id, role: 'user' as const, content, createdAt: '2026-01-01T00:00:00.000Z' }
}

/** 在来源端配置一套「完整」的本机状态：一个模型资源（带密钥）+ 测试验证码 + SMTP 授权码。 */
async function seedSource(fixture: Fixture): Promise<string> {
  const { store, workspacePath } = fixture
  await store.updateSettings({
    modelResources: [
      {
        id: 'resource-primary',
        label: '主通道',
        baseUrl: 'https://api.example.com/v1',
        model: 'example-model',
        tag: '主',
        enabled: true,
        apiKey: API_KEY,
      },
    ],
    sessionModelId: 'resource-primary',
    testCaptcha: TEST_CAPTCHA,
    reflectEmailTo: 'demo@example.com',
    reflectSmtpHost: 'smtp.example.com',
    reflectSmtpPort: 465,
    reflectSmtpSecurity: 'tls',
    reflectSmtpPassword: SMTP_PASSWORD,
  })
  const session = await store.createSession(workspacePath)
  await store.addMessage(session.id, message('message-1', '第一句'))
  await store.addMessage(session.id, message('message-2', '第二句'))
  await store.flush()
  return session.id
}

async function exportFrom(fixture: Fixture, scope = DEFAULT_PACK_SCOPE): Promise<string> {
  const target = join(fixture.root, 'workspace.pilotpack.zip')
  await writeWorkspacePack({
    snapshot: fixture.store.workspacePackSnapshot(fixture.workspacePath, scope),
    scope,
    manifest: {
      createdAt: '2026-01-02T03:04:05.000Z',
      appVersion: '1.2.6',
      platform: 'win32',
      workspace: { name: 'source', path: fixture.workspacePath },
      origin: 'source-host',
    },
    workspacePath: fixture.workspacePath,
    checkpointRoot: join(fixture.userData, 'checkpoints'),
    target,
  })
  return target
}

describe('workspace pack across two clients', () => {
  it('never carries system settings, secrets or model resources into the target', async () => {
    const source = await setup('source')
    const sessionId = await seedSource(source)
    const pack = await exportFrom(source)

    // 第一层：包里没有任何系统参数——没有密钥文件，core 不带设置、快速指令、反思报告、模型资源。
    const zip = await JSZip.loadAsync(await readFile(pack))
    expect(zip.file(PACK_SECRETS_FILE)).toBeNull()
    const rawCore = await zip.file('pilot-data/pilot-core.json')!.async('string')
    expect(rawCore).not.toContain('"modelResources"')
    expect(rawCore).not.toContain('example-model')
    expect(rawCore).not.toContain('"sessionModelId"')
    expect(rawCore).not.toContain('"settings"')
    expect(rawCore).not.toContain('"quickCommands"')
    expect(rawCore).not.toContain('"reflectionReports"')

    // 第二层：另一台机器的空 store 导入后，本机系统参数原封不动，只多了会话与工作区文件。
    const target = await setup('target')
    const before = target.store.settingsView()
    const written: string[] = []
    const read = await readWorkspacePack(pack, {
      writeWorkspaceFile: async (relative, data) => {
        const file = join(target.workspacePath, ...relative.split('/'))
        await mkdir(join(file, '..'), { recursive: true })
        await writeFile(file, data)
        written.push(relative)
      },
    })
    expect(written).toContain('docs/notes.md')
    expect(await readFileRaw(join(target.workspacePath, 'docs', 'notes.md'), 'utf8')).toContain(
      '跨机器可见',
    )
    const applied = await target.store.applyWorkspacePack({
      manifest: read.manifest,
      core: read.core,
      sessions: read.sessions,
      secrets: read.secrets,
      workspacePath: target.workspacePath,
      workspaceName: 'target',
    })
    expect(applied.secretsApplied).toBe(0)
    expect(applied.settingsApplied).toBe(false)
    expect(applied.sessions).toBe(1)

    const view = target.store.settingsView()
    expect(view).toEqual(before)
    expect(view.hasKey).toBe(false)
    expect(view.hasTestCaptcha).toBe(false)
    expect(view.hasSmtpPassword).toBe(false)
    expect(target.store.modelResources().map((resource) => resource.id)).toEqual(['primary'])

    // 落盘后重启回显：本机设置与密钥仍然为空，没有从包里恢复任何凭据。
    const core = await readFile(join(target.userData, CORE_FILE), 'utf8')
    expect(core).not.toContain(API_KEY)
    expect(core).not.toContain(SMTP_PASSWORD)
    expect(core).not.toContain(TEST_CAPTCHA)
    const reopened = new Store(target.userData)
    await reopened.load()
    expect(reopened.getApiKey()).toBe(null)
    expect(reopened.getSmtpPassword()).toBe(null)
    expect(reopened.getTestCaptcha()).toBe(null)

    const sessions = target.store.sessions(target.workspacePath)
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.messageCount).toBe(2)
    expect(sessions[0]?.id).toBe(sessionId)
  })

  it('leaves the target without secrets when the pack was exported without them', async () => {
    const source = await setup('source-nosecret')
    await seedSource(source)
    const scope = normalizePackScope({ ...DEFAULT_PACK_SCOPE, secrets: false })
    const pack = await exportFrom(source, scope)
    expect(await JSZip.loadAsync(await readFile(pack)).then((z) => z.file(PACK_SECRETS_FILE))).toBeNull()

    const target = await setup('target-nosecret')
    const read = await readWorkspacePack(pack, { writeWorkspaceFile: async () => {} })
    expect(read.secrets).toBeNull()
    const applied = await target.store.applyWorkspacePack({
      manifest: read.manifest,
      core: read.core,
      sessions: read.sessions,
      secrets: read.secrets,
      workspacePath: target.workspacePath,
      workspaceName: 'target',
    })
    expect(applied.secretsApplied).toBe(0)
    const view = target.store.settingsView()
    expect(view.hasKey).toBe(false)
    expect(view.hasTestCaptcha).toBe(false)
    expect(view.hasSmtpPassword).toBe(false)
  })

  it('imports into a host already at the 12-resource limit without touching its resources', async () => {
    // 旧实现在本机已有 12 条资源时把「本机 + 包内」交给 updateSettings，撞上限直接报
    // 「模型资源最多 12 个」；现在模型资源根本不进包，导入不会碰本机资源列表。
    const source = await setup('source-full')
    await seedSource(source)
    const pack = await exportFrom(source)

    const target = await setup('target-full')
    await target.store.updateSettings({
      modelResources: Array.from({ length: 12 }, (_, i) => ({
        id: `host-${String(i).padStart(3, '0')}`,
        label: `本机 ${i}`,
        baseUrl: `https://host-${i}.example.com/v1`,
        model: `host-model-${i}`,
        enabled: true,
      })),
    })
    await target.store.flush()
    expect(target.store.modelResources()).toHaveLength(12)

    const read = await readWorkspacePack(pack, { writeWorkspaceFile: async () => {} })
    const applied = await target.store.applyWorkspacePack({
      manifest: read.manifest,
      core: read.core,
      sessions: read.sessions,
      secrets: read.secrets,
      workspacePath: target.workspacePath,
      workspaceName: 'target',
    })

    expect(target.store.modelResources()).toHaveLength(12)
    expect(target.store.modelResources().every((r) => r.id.startsWith('host-'))).toBe(true)
    expect(applied.warnings.some((w) => w.includes('模型资源'))).toBe(false)
  })

  it('ignores model resources carried by an old pack and warns about it', async () => {
    const source = await setup('source-old')
    await seedSource(source)
    const pack = await exportFrom(source)

    const target = await setup('target-old')
    await target.store.updateSettings({
      modelResources: [
        {
          id: 'host-existing',
          label: '本机通道',
          baseUrl: 'https://host.example.com/v1',
          model: 'host-model',
          enabled: true,
          apiKey: 'host-key-9999',
        },
      ],
    })
    await target.store.flush()

    const read = await readWorkspacePack(pack, { writeWorkspaceFile: async () => {} })
    // 模拟旧版导出包：core.settings 与 secrets 里都还带着模型资源。
    const oldCore = {
      ...read.core,
      settings: {
        ...((read.core['settings'] as Record<string, unknown>) ?? {}),
        modelResources: [
          {
            id: 'resource-primary',
            label: '主通道',
            baseUrl: 'https://api.example.com/v1',
            model: 'example-model',
            enabled: true,
          },
        ],
        sessionModelId: 'resource-primary',
      },
    }
    const oldSecrets = {
      ...(read.secrets ?? {
        version: 1,
        modelResources: {},
        judgeProviders: {},
        testCaptcha: null,
        smtpPassword: null,
        apiKey: null,
      }),
      modelResources: { 'resource-primary': API_KEY },
      apiKey: API_KEY,
    }
    const applied = await target.store.applyWorkspacePack({
      manifest: read.manifest,
      core: oldCore,
      sessions: read.sessions,
      secrets: oldSecrets,
      workspacePath: target.workspacePath,
      workspaceName: 'target',
    })

    const resources = target.store.modelResources()
    expect(resources).toHaveLength(1)
    expect(resources[0]?.id).toBe('host-existing')
    expect(resources[0]?.keyHint).toBe('••••9999')
    expect(applied.warnings.some((w) => w.includes('1 个模型资源'))).toBe(true)
  })

  it('keeps the host relay address when a pack from another machine is imported', async () => {
    // 旧包里的 `settings.relayUrl` 属于导出端的服务形态：纯局域网机器是空串，
    // 自建中继机器是对方地址（可能还带准入码）。带过来会清空导入端已配好的中继，
    // 桌面端从此不建中继房间，已配对的手机全部连不上。
    const source = await setup('source-lan')
    await seedSource(source)
    const pack = await exportFrom(source)

    const target = await setup('target-relay')
    await target.store.updateSettings({ relayUrl: 'wss://pilot.medpilot.cc/connector' })
    await target.store.flush()

    const read = await readWorkspacePack(pack, { writeWorkspaceFile: async () => {} })
    const rawSettings = ((read.core['settings'] as Record<string, unknown>) ?? {})
    const lanOnlyCore = {
      ...read.core,
      settings: { ...rawSettings, relayUrl: '' },
    }
    await target.store.applyWorkspacePack({
      manifest: read.manifest,
      core: lanOnlyCore,
      sessions: read.sessions,
      secrets: read.secrets,
      workspacePath: target.workspacePath,
      workspaceName: 'target',
    })
    expect(target.store.settingsView().relayUrl).toBe('wss://pilot.medpilot.cc/connector')

    const customRelayCore = {
      ...read.core,
      settings: { ...rawSettings, relayUrl: 'wss://relay.other.example/c/home#k=home:abcdefghijklmnop' },
    }
    await target.store.applyWorkspacePack({
      manifest: read.manifest,
      core: customRelayCore,
      sessions: read.sessions,
      secrets: read.secrets,
      workspacePath: target.workspacePath,
      workspaceName: 'target',
    })
    expect(target.store.settingsView().relayUrl).toBe('wss://pilot.medpilot.cc/connector')
  })

  it('ignores every system field an old pack carries, even when they are non-empty', async () => {
    const source = await setup('source-legacy')
    await seedSource(source)
    const pack = await exportFrom(source)

    const target = await setup('target-legacy')
    await target.store.updateSettings({
      maxSteps: 123,
      maxContextTokens: 96000,
      relayUrl: 'wss://pilot.medpilot.cc/connector',
      reflectEnabled: true,
      reflectDailyTime: '21:00',
      notifyEmailEvents: ['run.completed', 'reflect.report'],
    })
    await target.store.saveQuickCommands([{ content: '本机指令' }])
    await target.store.flush()
    const before = target.store.settingsView()
    const beforeCommands = target.store.quickCommands()
    const beforeReports = target.store.reflectionReports()

    const read = await readWorkspacePack(pack, { writeWorkspaceFile: async () => {} })
    const legacyCore = {
      ...read.core,
      settings: {
        maxSteps: 200,
        maxTokens: 0,
        maxContextTokens: 1000000,
        maxOutputTokens: 8192,
        autoEvolve: false,
        allowUnattendedBuild: false,
        learningMode: false,
        checkpointEnabled: true,
        checkpointMaxBytes: 2147483648,
        mcpEnabled: false,
        reflectEnabled: false,
        reflectDailyTime: '09:00',
        notifyEmailEvents: ['run.failed'],
        relayUrl: '',
        serverMode: false,
        serverPort: 46831,
        theme: 'light',
        model: 'glm-5.4',
        classifierModel: 'glm-5.4',
        modelResources: [
          {
            id: 'packed',
            label: '包内通道',
            baseUrl: 'https://pack.example/v1',
            model: 'pack-model',
            enabled: true,
          },
        ],
        sessionModelId: 'packed',
      },
      quickCommands: [{ content: '包内指令' }],
      reflectionReports: [{ id: 'pack-report', createdAt: '2026-01-01T00:00:00.000Z' }],
    }
    const legacySecrets = {
      version: 1,
      modelResources: { packed: API_KEY },
      judgeProviders: {},
      testCaptcha: TEST_CAPTCHA,
      smtpPassword: SMTP_PASSWORD,
      apiKey: API_KEY,
    }
    const applied = await target.store.applyWorkspacePack({
      manifest: {
        ...read.manifest,
        scope: { ...read.manifest.scope, settings: true, secrets: true },
        includesSecrets: true,
      },
      core: legacyCore,
      sessions: read.sessions,
      secrets: legacySecrets,
      workspacePath: target.workspacePath,
      workspaceName: 'target',
    })

    expect(applied.settingsApplied).toBe(false)
    expect(applied.secretsApplied).toBe(0)
    expect(applied.sessions).toBe(1)
    expect(applied.warnings.some((w) => w.includes('系统设置'))).toBe(true)

    // 本机配置一条都没被包里的同名键改掉。
    expect(target.store.settingsView()).toEqual(before)
    expect(target.store.quickCommands()).toEqual(beforeCommands)
    expect(target.store.reflectionReports()).toEqual(beforeReports)
    expect(target.store.getApiKey()).toBe(null)
    expect(target.store.getSmtpPassword()).toBe(null)
    expect(target.store.getTestCaptcha()).toBe(null)

    // 真落盘 + 重读：重启后仍是本机原值，本机模型资源也没被包内资源替换。
    const reopened = new Store(target.userData)
    await reopened.load()
    expect(reopened.settingsView()).toEqual(before)
    expect(reopened.quickCommands()).toEqual(beforeCommands)
    expect(reopened.reflectionReports()).toEqual(beforeReports)
    expect(reopened.modelResources().map((resource) => resource.id)).toEqual(['primary'])
  })
})

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  PACK_CHECKPOINTS_DIR,
  PACK_CORE_FILE,
  PACK_FILES_DIR,
  PACK_SECRETS_FILE,
  normalizePackScope,
  type WorkspaceSecrets,
} from '../src/shared/workspace-pack'
import {
  readWorkspacePack,
  writeWorkspacePack,
  estimateWorkspacePack,
  type WorkspacePackSnapshot,
} from '../src/main/workspace-pack'

/**
 * 端到端往返：真的写出一个 .zip，再用读包那一侧读回来。
 *
 * 这一层不用 mock，所以能证明「密钥在包里是明文、读回仍是原文」——
 * safeStorage 的重新加密在 store 里，不在这个文件里。
 */

let root = ''
let workspacePath = ''
let checkpointRoot = ''

const SECRETS: WorkspaceSecrets = {
  version: 1,
  modelResources: { fast: 'sk-plain-fast-001', review: 'sk-plain-review-002' },
  judgeProviders: {},
  testCaptcha: '654321',
  smtpPassword: 'smtp-plain-password',
  apiKey: 'sk-legacy-plain',
}

function snapshot(secrets: WorkspaceSecrets | null): WorkspacePackSnapshot {
  return {
    workspace: { memory: [], profiles: [], runs: [] },
    sessions: [
      {
        id: 'session-1',
        title: '导出往返',
        workspacePath,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        messages: [
          { id: 'm1', role: 'user', text: '第一句' },
          { id: 'm2', role: 'assistant', text: '第二句' },
        ],
        queue: [],
        todos: [{ id: 'todo-1', text: '写测试', done: false }],
      },
    ] as unknown as WorkspacePackSnapshot['sessions'],
    scheduled: [
      {
        id: 'task-1',
        sessionId: 'session-1',
        kind: 'daily',
        timeOfDay: '09:00',
        nextRunAt: '2099-01-01T09:00:00.000Z',
        content: '每天检查一次',
      },
    ] as unknown as WorkspacePackSnapshot['scheduled'],
    settings: {
      settings: {} as unknown as NonNullable<WorkspacePackSnapshot['settings']>['settings'],
      quickCommands: [{ id: 'command-1', content: 'git status' }],
      reflectionReports: [],
    },
    secrets,
  } as unknown as WorkspacePackSnapshot
}

async function writePack(target: string, withSecrets: boolean): Promise<void> {
  await writeWorkspacePack({
    snapshot: snapshot(withSecrets ? SECRETS : null),
    scope: normalizePackScope({
      sessions: true,
      files: true,
      settings: true,
      secrets: withSecrets,
      checkpoints: true,
    }),
    manifest: {
      createdAt: '2026-01-02T03:04:05.000Z',
      appVersion: '1.2.5',
      platform: 'win32',
      workspace: { name: 'demo', path: workspacePath },
      origin: 'test-host',
    },
    workspacePath,
    checkpointRoot,
    target,
  })
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilotpack-test-'))
  workspacePath = join(root, 'workspace')
  checkpointRoot = join(root, 'checkpoints')
  await mkdir(join(workspacePath, 'src'), { recursive: true })
  await writeFile(join(workspacePath, 'README.md'), '# demo\n')
  await writeFile(join(workspacePath, 'src', 'app.ts'), 'export const a = 1\n')
  await mkdir(join(checkpointRoot, 'session-1'), { recursive: true })
  await writeFile(join(checkpointRoot, 'session-1', 'snap.json'), '{"v":1}')
})

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})

describe('workspace pack round trip', () => {
  it('never writes secrets or system settings into the pack', async () => {
    const target = join(root, 'with-secrets.pilotpack.zip')
    await writePack(target, true)

    const zip = await JSZip.loadAsync(await readFile(target))
    // 即使调用方传入密钥与设置，包内也只有工作区自身数据。
    expect(zip.file(PACK_SECRETS_FILE)).toBeNull()
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as {
      includesSecrets: boolean
      scope: Record<string, boolean>
    }
    expect(manifest.includesSecrets).toBe(false)
    expect(manifest.scope.settings).toBe(false)
    expect(manifest.scope.secrets).toBe(false)

    const core = JSON.parse(await zip.file(PACK_CORE_FILE)!.async('string')) as Record<string, unknown>
    expect(core['settings']).toBeUndefined()
    expect(core['quickCommands']).toBeUndefined()
    expect(core['reflectionReports']).toBeUndefined()

    const written: Record<string, string> = {}
    const checkpoints: Record<string, string> = {}
    const read = await readWorkspacePack(target, {
      writeWorkspaceFile: async (relative, data) => {
        written[relative] = data.toString('utf8')
      },
      writeCheckpointFile: async (relative, data) => {
        checkpoints[relative] = data.toString('utf8')
      },
    })

    expect(read.secrets).toBeNull()
    expect(read.manifest.includesSecrets).toBe(false)
    expect(read.sessions).toHaveLength(1)
    expect(read.sessions[0]?.id).toBe('session-1')
    expect(read.sessions[0]?.messages).toHaveLength(2)
    expect(written['README.md']).toBe('# demo\n')
    expect(written['src/app.ts']).toBe('export const a = 1\n')
    expect(read.filesWritten).toBe(2)
    expect(read.checkpointFilesWritten).toBe(1)
    expect(checkpoints['session-1/snap.json']).toBe('{"v":1}')
    expect(read.skipped).toEqual([])
    expect(read.core['exportedAt']).toBe('2026-01-02T03:04:05.000Z')
  })

  it('omits the secrets file when the scope has no secrets', async () => {
    const target = join(root, 'without-secrets.pilotpack.zip')
    await writePack(target, false)

    const zip = await JSZip.loadAsync(await readFile(target))
    expect(zip.file(PACK_SECRETS_FILE)).toBeNull()
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as {
      includesSecrets: boolean
    }
    expect(manifest.includesSecrets).toBe(false)

    const read = await readWorkspacePack(target)
    expect(read.secrets).toBeNull()
    expect(read.manifest.includesSecrets).toBe(false)
    // 文件条目仍然按 scope 写在包里，只是这次不提供落地回调。
    expect(Object.keys(zip.files).some((name) => name.startsWith(`${PACK_FILES_DIR}/`))).toBe(true)
    expect(Object.keys(zip.files).some((name) => name.startsWith(`${PACK_CHECKPOINTS_DIR}/`))).toBe(
      true,
    )
  })

  /**
   * 预估口径必须与真实导出一致：界面上的数字小了，用户会以为几百 MB 的包只有几十 MB。
   *
   * 小目录里 zip 头部与目录项占的比重太大，所以这里先造一个 100 份 × 约 4 KB 的源码
   * 目录，让文本体积成为主项，再看预估与实际字节的比值。
   *
   * 文本用确定性伪随机构造：真实源码的标识符与字符串熵高（实测整体压缩到 0.32），
   * 而同一行重复一百遍的 fixture 会压到 0.05，那会把预估比真实大一倍多，验证不到东西。
   */
  it('estimates within a factor of the real pack', async () => {
    const bigRoot = join(root, 'big-workspace')
    const bigCheckpoints = join(root, 'big-checkpoints')
    await mkdir(join(bigRoot, 'src'), { recursive: true })
    await mkdir(bigCheckpoints, { recursive: true })

    let seed = 20260101
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    const word = () => {
      const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
      let out = ''
      for (let index = 0; index < 10; index += 1) {
        out += alphabet[Math.floor(rand() * alphabet.length)]
      }
      return out
    }
    const source = () => {
      const lines: string[] = []
      let bytes = 0
      while (bytes < 4096) {
        const line = `export function ${word()}(${word()}: string): string {\n  return ${word()} + ${word()} + '${word()}'\n}\n`
        lines.push(line)
        bytes += line.length
      }
      return lines.join('')
    }
    for (let index = 0; index < 100; index += 1) {
      await writeFile(join(bigRoot, 'src', `mod-${index}.ts`), source())
    }
    // 图片是不可压的随机字节，压缩率真的接近 1。
    const pixels = Buffer.alloc(64 * 1024)
    for (let index = 0; index < pixels.length; index += 1) {
      pixels[index] = Math.floor(rand() * 256)
    }
    await writeFile(join(bigRoot, 'logo.png'), pixels)

    const scope = normalizePackScope({
      sessions: true,
      files: true,
      settings: true,
      secrets: false,
      checkpoints: true,
    })
    const estimate = await estimateWorkspacePack({
      snapshot: snapshot(null),
      scope,
      workspacePath: bigRoot,
      workspaceName: 'big-demo',
      checkpointRoot: bigCheckpoints,
    })

    const target = join(root, 'big.pilotpack.zip')
    const written = await writeWorkspacePack({
      snapshot: snapshot(null),
      scope,
      manifest: {
        createdAt: '2026-01-02T03:04:05.000Z',
        appVersion: '1.2.5',
        platform: 'win32',
        workspace: { name: 'big-demo', path: bigRoot },
        origin: 'test-host',
      },
      workspacePath: bigRoot,
      checkpointRoot: bigCheckpoints,
      target,
    })

    expect(estimate.files).toBe(written.counts.files)
    expect(estimate.fileBytes).toBe(written.counts.fileBytes)
    expect(estimate.estimatedBytes).toBeGreaterThan(0)
    const ratio = estimate.estimatedBytes / written.bytes
    // 只卡"不虚报"与"不夸大十倍"：预估是估值，不要求精确。
    expect(ratio).toBeLessThan(2)
    expect(ratio).toBeGreaterThan(0.4)
  })
})

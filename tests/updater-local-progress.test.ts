import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateRelease, UpdateState } from '../src/shared/types'

vi.mock('electron', () => ({
  app: { getVersion: () => '2.3.0-dev', isPackaged: true, quit: () => undefined },
  net: {
    fetch: async () => {
      throw new Error('开发版取本机包时不该联网')
    },
  },
}))

const { UpdaterService } = await import('../src/main/updater')

/**
 * 开发版的「下载」是把本机更新目录里的安装包复制进 `updates/`。
 * 这里钉的是可观测性：复制途中必须发出带字节数的中间态，否则进度弹框只会
 * 从 0% 跳到 100%，用户看不到任何推进。
 */
describe('updater local download progress', () => {
  let root = ''

  beforeEach(() => {
    root = ''
  })

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined)
  })

  it('reports byte-level progress while copying the local installer', async () => {
    root = await mkdtemp(join(tmpdir(), 'pilot-updater-local-'))
    const sourceDir = join(root, 'dev-updates')
    await mkdir(sourceDir, { recursive: true })

    // 6 MB 至少切成 6 块：必定出现一次 transferred < total 的中间态。
    const payload = Buffer.alloc(6 * 1024 * 1024, 7)
    const installer = join(sourceDir, 'Pilot-Dev-9.9.9-x64-setup.exe')
    await writeFile(installer, payload)

    const release: UpdateRelease = {
      version: '9.9.9-dev',
      channel: 'dev',
      platform: 'Windows 10 / 11 · x64',
      date: '2026-12-11',
      size: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex'),
      notes: '',
      url: pathToFileURL(installer).href,
    }

    const states: UpdateState[] = []
    const service = new UpdaterService({
      currentVersion: '2.3.0-dev',
      channel: 'dev',
      userDataDir: root,
      isPackaged: true,
      supported: true,
      devUpdateDir: sourceDir,
      onState: (state) => states.push(state),
    })
    // 检查阶段已经确认有新版，直接从 available 开始下载。
    ;(service as unknown as { state: UpdateState }).state = {
      ...service.stateSnapshot(),
      status: 'available',
      release,
    }

    await service.download()

    const copying = states.filter((state) => state.status === 'downloading')
    // 中间态：含字节数、progress 落在 (0, 1) 之间、单调不减。
    const midway = copying.filter((state) => state.transferred > 0 && state.transferred < payload.length)
    expect(midway.length).toBeGreaterThan(0)
    for (const state of midway) {
      expect(state.progress).toBeGreaterThan(0)
      expect(state.progress).toBeLessThan(1)
      expect(state.total).toBe(payload.length)
    }
    const progresses = copying.map((state) => state.progress)
    expect(progresses).toEqual([...progresses].sort((a, b) => a - b))

    const last = states[states.length - 1]!
    expect(last.status).toBe('ready')
    expect(last.progress).toBe(1)
    expect(last.transferred).toBe(payload.length)
  })
})

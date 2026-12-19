// 远程派单结算结论的落盘：remoteOutcome / remoteSettledAt / reportedAt 必须真存盘、
// 重启回显，脏值在读取时被白名单挡掉；「派给远程 Pilot」台账的 lost / timeout 状态
// 同样要重启后还在。
//
// 落盘口径沿用 persist-roundtrip：先写，再读磁盘字节断言，最后 new Store().load()
// 重读断言，避免「只改内存也算过」。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
import { CORE_FILE } from '../src/main/session-store'
import { resolveDispatchView, type DispatchProbe } from '../src/main/ipc/specialists'
import type { RemoteDispatchOutcome } from '../src/shared/types'

const cleanups: string[] = []
let root = ''
let workspacePath = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-dispatch-remote-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  workspacePath = join(root, 'workspace')
  await mkdir(workspacePath, { recursive: true })
})

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

interface Harness {
  store: Store
  specialistId: string
}

async function open(): Promise<Harness> {
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  const specialist = await store.saveSpecialist({ name: '调度专员', primaryRoot: workspace.path })
  await store.bindSpecialist(specialist.id, session.id)
  return { store, specialistId: specialist.id }
}

function remoteDispatchInput(specialistId: string, sessionId = 'remote-s-worker') {
  return {
    specialistId,
    sessionId,
    workspacePath: '',
    hostId: 'mac-mini-dev',
    targetName: 'mac-mini-dev',
    content: '把构建脚本改好',
    source: 'agent' as const,
  }
}

describe('远程派单结算结论落盘', () => {
  it('写入五态结论：磁盘字节里有 remoteOutcome/remoteSettledAt/reportedAt，冷启动后读回一致', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch(remoteDispatchInput(h.specialistId))
    const id = h.store.specialistDispatches(h.specialistId)[0]?.id ?? ''
    await h.store.settleSpecialistDispatchRemote(id, 'completed', '2026-12-16T10:20:00.000Z')
    await h.store.flush()

    const onDisk = await readFile(join(userDataDir, CORE_FILE), 'utf8')
    // 磁盘是紧凑 JSON（无空格）。
    expect(onDisk).toContain('"remoteOutcome":"completed"')
    expect(onDisk).toContain('"remoteSettledAt":"2026-12-16T10:20:00.000Z"')
    expect(onDisk).toContain('"reportedAt":"2026-12-16T10:20:00.000Z"')

    const reloaded = new Store()
    await reloaded.load()
    const row = reloaded.specialistDispatches(h.specialistId)[0]
    expect(row?.remoteOutcome).toBe('completed')
    expect(row?.remoteSettledAt).toBe('2026-12-16T10:20:00.000Z')
    expect(row?.reportedAt).toBe('2026-12-16T10:20:00.000Z')
    // 重启后看板要直接显示终态，不能退回「远程执行」。
    const probe: DispatchProbe = { isRunning: () => false, session: () => null }
    expect(resolveDispatchView(row!, probe).state).toBe('done')
  })

  it('五种结论都能落盘并回显，看板映射与之一致', async () => {
    const expected: Record<RemoteDispatchOutcome, string> = {
      completed: 'done',
      failed: 'failed',
      stopped: 'stopped',
      lost: 'lost',
      timeout: 'timeout',
    }
    for (const outcome of Object.keys(expected) as RemoteDispatchOutcome[]) {
      const h = await open()
      await h.store.recordSpecialistDispatch(remoteDispatchInput(h.specialistId))
      const id = h.store.specialistDispatches(h.specialistId)[0]?.id ?? ''
      expect(await h.store.settleSpecialistDispatchRemote(id, outcome)).toBe(true)
      await h.store.flush()

      const reloaded = new Store()
      await reloaded.load()
      const row = reloaded.specialistDispatches(h.specialistId)[0]
      expect(row?.remoteOutcome).toBe(outcome)
      expect(row?.remoteSettledAt).toEqual(expect.any(String))
      const probe: DispatchProbe = { isRunning: () => false, session: () => null }
      expect(resolveDispatchView(row!, probe).state).toBe(expected[outcome])
    }
  })

  it('结算不覆盖已有的 reportedAt（只补空的那一个时间）', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch(remoteDispatchInput(h.specialistId))
    const id = h.store.specialistDispatches(h.specialistId)[0]?.id ?? ''
    await h.store.markSpecialistDispatchReported(id, '2026-12-16T10:10:00.000Z')
    await h.store.settleSpecialistDispatchRemote(id, 'failed', '2026-12-16T10:20:00.000Z')
    const row = h.store.specialistDispatches(h.specialistId)[0]
    expect(row?.reportedAt).toBe('2026-12-16T10:10:00.000Z')
    expect(row?.remoteOutcome).toBe('failed')
  })

  it('记录已经被删时结算返回 false，不凭空造一条', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch(remoteDispatchInput(h.specialistId))
    expect(await h.store.settleSpecialistDispatchRemote('not-there', 'lost')).toBe(false)
    expect(h.store.specialistDispatches(h.specialistId)).toHaveLength(1)
    expect(h.store.specialistDispatches(h.specialistId)[0]?.remoteOutcome).toBeUndefined()
  })

  it('磁盘里出现眼名的结论值：读取时白名单挡掉，当「还没结算」', async () => {
    const h = await open()
    await h.store.recordSpecialistDispatch(remoteDispatchInput(h.specialistId))
    await h.store.flush()
    const path = join(userDataDir, CORE_FILE)
    const raw = await readFile(path, 'utf8')
    const tampered = raw.replace(
      '"content":"把构建脚本改好"',
      '"content":"把构建脚本改好","remoteOutcome":"bogus","remoteSettledAt":12345',
    )
    expect(tampered).not.toBe(raw)
    await writeFile(path, tampered, 'utf8')

    const reloaded = new Store()
    await reloaded.load()
    const row = reloaded.specialistDispatches(h.specialistId)[0]
    expect(row?.remoteOutcome).toBeUndefined()
    expect(row?.remoteSettledAt).toBeUndefined()
    const probe: DispatchProbe = { isRunning: () => false, session: () => null }
    expect(resolveDispatchView(row!, probe).state).toBe('remote')
  })
})

describe('「派给远程 Pilot」台账的 lost / timeout 状态', () => {
  it('updateRemoteDispatchStatus 接受 lost / timeout，并落盘、重启回显', async () => {
    for (const status of ['lost', 'timeout'] as const) {
      const hh = await open()
      await hh.store.recordRemoteDispatch({
        hostId: `host-${status}`,
        sessionId: `sess-${status}`,
        content: '把构建脚本改好',
      })
      const id = hh.store.remoteDispatches(`host-${status}`)[0]?.id ?? ''
      expect(await hh.store.updateRemoteDispatchStatus(id, status)).toBe(true)
      await hh.store.flush()

      const reloaded = new Store()
      await reloaded.load()
      expect(reloaded.remoteDispatches(`host-${status}`)[0]?.status).toBe(status)
    }
  })
})

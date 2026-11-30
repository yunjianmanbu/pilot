import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  markerPath,
  portOwnedByAccount,
  readAccountMarker,
  writeAccountMarker,
} from '../src/main/browser/launcher'
import type { BrowserAccount } from '../src/shared/browser-accounts'

const roots: string[] = []

async function freshDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-browser-marker-'))
  roots.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true })
})

function account(over: Partial<BrowserAccount> = {}): BrowserAccount {
  return {
    id: 'xiaohongshu-a',
    platform: 'xiaohongshu',
    platformLabel: '小红书',
    label: '账号A',
    browser: 'edge',
    profileDir: '',
    port: 9335,
    loginUrl: '',
    notes: '',
    sessions: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt: '',
    authState: 'unknown',
    authCheckedAt: '',
    authAccountName: '',
    lease: null,
    ...over,
  }
}

describe('端口归属（防止把内容发到别人的号上）', () => {
  it('没启动标记 → 不认这个端口', async () => {
    const dir = await freshDir()
    expect(await portOwnedByAccount(account({ profileDir: dir }))).toBe(false)
  })

  it('启动后写了标记 → 端口属于本账号', async () => {
    const dir = await freshDir()
    const item = account({ profileDir: dir })
    await writeAccountMarker(item)
    expect(await portOwnedByAccount(item)).toBe(true)
    const marker = await readAccountMarker(dir)
    expect(marker?.accountId).toBe(item.id)
    expect(marker?.port).toBe(item.port)
  })

  it('标记里的端口与账号当前端口不符 → 不算归属（改过端口就得重新打开）', async () => {
    const dir = await freshDir()
    await writeAccountMarker(account({ profileDir: dir, port: 9335 }))
    expect(await portOwnedByAccount(account({ profileDir: dir, port: 9336 }))).toBe(false)
  })

  it('同一目录换了账号 id → 不算归属（防止两个账号共用一份 profile）', async () => {
    const dir = await freshDir()
    await writeAccountMarker(account({ profileDir: dir, id: 'xiaohongshu-a' }))
    expect(await portOwnedByAccount(account({ profileDir: dir, id: 'xiaohongshu-b' }))).toBe(false)
  })

  it('标记文件损坏时当作没有标记，不抛错', async () => {
    const dir = await freshDir()
    await writeFile(markerPath(dir), '{ not json', 'utf8')
    expect(await readAccountMarker(dir)).toBeNull()
    expect(await portOwnedByAccount(account({ profileDir: dir }))).toBe(false)
  })

  it('没有 profile 目录时不写标记（避免在任意路径下落文件）', async () => {
    const item = account({ profileDir: '' })
    await writeAccountMarker(item)
    expect(await readAccountMarker('')).toBeNull()
  })
})

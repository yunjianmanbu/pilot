import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserAccountStore } from '../src/main/browser/accounts'
import { FIRST_ACCOUNT_PORT, sessionAmbiguities } from '../src/shared/browser-accounts'

const roots: string[] = []

async function freshStore(): Promise<{ store: BrowserAccountStore; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-browser-accounts-'))
  roots.push(dir)
  return { store: new BrowserAccountStore(dir), dir }
}

afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('账号库落盘', () => {
  it('空目录按空表处理，不抛错', async () => {
    const { store } = await freshStore()
    expect(await store.list()).toEqual([])
  })

  it('新账号各自拿到一个递增端口并落到 userData 下的 profileRoot', async () => {
    const { store } = await freshStore()
    const first = await store.upsert({ platform: '小红书', label: '号A' })
    const second = await store.upsert({ platform: 'xiaohongshu', label: '号B' })

    expect(first.port).toBe(FIRST_ACCOUNT_PORT)
    expect(second.port).toBe(FIRST_ACCOUNT_PORT + 1)
    expect(first.platform).toBe('xiaohongshu')
    // 关键前提：两个同平台账号的 profile 必须不同目录，否则登录态会互相覆盖。
    expect(first.profileDir).not.toBe(second.profileDir)
    expect(first.profileDir.startsWith(store.profileRoot)).toBe(true)
    expect(second.profileDir.startsWith(store.profileRoot)).toBe(true)
  })

  it('并发登记不会互相覆盖（写操作串行化）', async () => {
    const { store } = await freshStore()
    await Promise.all([
      store.upsert({ platform: 'xiaohongshu', label: 'A' }),
      store.upsert({ platform: 'douyin', label: 'B' }),
      store.upsert({ platform: 'weibo', label: 'C' }),
    ])
    const accounts = await store.list()
    expect(accounts.map((item) => item.label).sort()).toEqual(['A', 'B', 'C'])
    expect(new Set(accounts.map((item) => item.port)).size).toBe(3)
  })

  it('重复 upsert 同一 id 是更新，端口与创建时间保持不变', async () => {
    const { store } = await freshStore()
    const created = await store.upsert({ platform: 'xiaohongshu', label: '旧名' })
    const updated = await store.upsert({ id: created.id, label: '新名' })
    expect(updated.id).toBe(created.id)
    expect(updated.label).toBe('新名')
    expect(updated.port).toBe(created.port)
    expect(updated.createdAt).toBe(created.createdAt)
    expect(await store.list()).toHaveLength(1)
  })

  it('绑定与解绑只动 sessions，且重复绑定不重复记录', async () => {
    const { store } = await freshStore()
    const account = await store.upsert({ platform: 'xiaohongshu', label: 'A' })

    await store.bind('s1', account.id)
    await store.bind('s1', account.id)
    expect((await store.get(account.id))?.sessions).toEqual(['s1'])

    await store.unbind('s1', account.id)
    expect((await store.get(account.id))?.sessions).toEqual([])
  })

  it('bindFirst 给了会话就绑定，没给就只返回账号', async () => {
    const { store } = await freshStore()
    const account = await store.upsert({ platform: 'xiaohongshu', label: 'A' })

    const loose = await store.bindFirst(undefined, account.id)
    expect(loose?.account.id).toBe(account.id)
    expect(loose?.replaced).toEqual([])
    expect((await store.get(account.id))?.sessions).toEqual([])

    await store.bindFirst('s2', account.id)
    expect((await store.get(account.id))?.sessions).toEqual(['s2'])
  })

  it('删除账号会一起删掉它自己管的 profile 目录', async () => {
    const { store } = await freshStore()
    const account = await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    await store.ensureProfileDir(account)
    expect((await stat(account.profileDir)).isDirectory()).toBe(true)

    await store.remove(account.id)
    expect(await store.list()).toEqual([])
    await expect(stat(account.profileDir)).rejects.toThrow()
  })

  it('profile 落盘后改名不影响读回（字段校验逐条兜底）', async () => {    const { store } = await freshStore()
    await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    const raw = JSON.parse(await readFile(store.filePath, 'utf8')) as {
      accounts: Array<Record<string, unknown>>
    }
    // 坏一条不该拖垮整张表。
    raw.accounts.push({ platform: '', label: '坏记录' })
    raw.accounts.push({ platform: 'douyin', label: '好记录' })
    const { writeFile } = await import('node:fs/promises')
    await writeFile(store.filePath, JSON.stringify(raw), 'utf8')

    const accounts = await store.list()
    expect(accounts.map((item) => item.label)).toEqual(['A', '好记录'])
  })

  it('一个会话可以同时绑不同平台的号，但同平台只留一个：第二个号顶掉第一个', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: '大号' })
    const b = await store.upsert({ platform: 'xiaohongshu', label: '小号' })
    const c = await store.upsert({ platform: 'douyin', label: '抖音号' })

    await store.bind('s1', a.id)
    // 不同平台互不影响：小红书与抖音可以同时绑在一个会话上。
    expect((await store.bind('s1', c.id))?.replaced).toEqual([])
    const boundIds = (await store.list())
      .filter((item) => item.sessions.includes('s1'))
      .map((item) => item.id)
      .sort()
    expect(boundIds).toEqual([a.id, c.id].sort())

    // 同平台第二个号是替换：旧号从本会话解绑，且被明确回报，便于界面告知用户。
    const replaced = (await store.bind('s1', b.id))?.replaced ?? []
    expect(replaced.map((item) => item.id)).toEqual([a.id])
    const after = await store.list()
    expect(after.find((item) => item.id === a.id)?.sessions).toEqual([])
    expect(after.find((item) => item.id === b.id)?.sessions).toEqual(['s1'])
    expect(after.find((item) => item.id === c.id)?.sessions).toEqual(['s1'])
    // 收敛后不再存在同平台歧义。
    expect(sessionAmbiguities(after, 's1')).toEqual([])

    // 别的会话的绑定不受影响。
    await store.bind('s2', a.id)
    await store.choose('s1', c.id)
    expect((await store.get(a.id))?.sessions).toEqual(['s2'])
  })

  it('旧数据里的同平台多绑仍能靠 choose 收敛到一个号', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: '大号' })
    const b = await store.upsert({ platform: 'xiaohongshu', label: '小号' })
    // 直接改造盘上数据，模拟旧版本「加号不解号」留下的状态。
    const file = JSON.parse(await readFile(store.filePath, 'utf8')) as {
      accounts: Array<{ id: string; sessions: string[] }>
    }
    for (const account of file.accounts) account.sessions = ['s1']
    await writeFile(store.filePath, JSON.stringify(file), 'utf8')
    expect(sessionAmbiguities(await store.list(), 's1')).toHaveLength(1)

    const picked = await store.choose('s1', b.id)
    expect(picked?.label).toBe('小号')
    const after = await store.list()
    expect(after.filter((item) => item.sessions.includes('s1')).map((item) => item.id)).toEqual([
      b.id,
    ])
    expect(after.find((item) => item.id === a.id)?.sessions).toEqual([])
    expect(sessionAmbiguities(after, 's1')).toEqual([])
  })

  it('choose 一个不存在的账号返回 null 且不落盘改动', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    await store.bind('s1', a.id)
    expect(await store.choose('s1', 'nope')).toBeNull()
    expect((await store.get(a.id))?.sessions).toEqual(['s1'])
  })

  it('会话没了就把绑定一起释放（删会话、删工作区都走这条路）', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    const b = await store.upsert({ platform: 'douyin', label: 'B' })
    await store.bind('s1', a.id)
    await store.bind('s2', a.id)
    await store.bind('s2', b.id)

    // 只释放 s1：s2 的绑定与另一平台都不受影响。
    expect(await store.releaseSessions(['s1'])).toBe(1)
    expect((await store.get(a.id))?.sessions).toEqual(['s2'])
    expect((await store.get(b.id))?.sessions).toEqual(['s2'])

    // 一次给一批、重复给同一个 id、给空串都得安全。
    expect(await store.releaseSessions(['s2', 's2', ''])).toBe(2)
    expect((await store.list()).every((item) => item.sessions.length === 0)).toBe(true)
    expect(await store.releaseSessions([])).toBe(0)
  })

  it('启动对账只留下现存会话，旧版本遗留的幽灵绑定被摘掉', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    await store.bind('live-1', a.id)
    await store.bind('gone-1', a.id)
    await store.bind('gone-2', a.id)

    expect(await store.reconcileSessions(['live-1'])).toBe(1)
    expect((await store.get(a.id))?.sessions).toEqual(['live-1'])
    // 已经没有脏数据时不落盘改动（返回 0 即无变化）。
    expect(await store.reconcileSessions(['live-1'])).toBe(0)
    expect((await store.get(a.id))?.sessions).toEqual(['live-1'])
  })

  it('副本继承原会话的平台账号：每平台仍只一个，且不动原会话', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    const b = await store.upsert({ platform: 'douyin', label: 'B' })
    await store.bind('origin', a.id)
    await store.bind('origin', b.id)

    expect(await store.inheritSessions('origin', 'fork-1')).toEqual(['A', 'B'])
    expect((await store.get(a.id))?.sessions).toEqual(['origin', 'fork-1'])
    expect((await store.get(b.id))?.sessions).toEqual(['origin', 'fork-1'])
    // 两个会话共用同一个号：不产生同平台歧义（歧义只看单个会话内部）。
    expect(sessionAmbiguities(await store.list(), 'fork-1')).toEqual([])
    // 重复继承是幂等的。
    await store.inheritSessions('origin', 'fork-1')
    expect((await store.get(a.id))?.sessions).toEqual(['origin', 'fork-1'])
    // 原会话为空或参数缺失时不乱改。
    expect(await store.inheritSessions('', 'fork-2')).toEqual([])
    expect(await store.inheritSessions('nobody', 'fork-2')).toEqual([])
  })
})

describe('账号窗口的租约（同一账号只能一个会话在操作）', () => {
  it('第一个会话来拿得上，第二个会话被拒并拿到占用者', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'A' })

    const first = await store.acquireLease(a.id, 's1')
    expect(first).toMatchObject({ ok: true, previous: null })
    expect((await store.get(a.id))?.lease?.sessionId).toBe('s1')

    // 同一账号就是同一个浏览器窗口：第二个会话不能默不作声地接着操作。
    const second = await store.acquireLease(a.id, 's2')
    expect(second).toMatchObject({ ok: false })
    expect(second && !second.ok ? second.holder.sessionId : '').toBe('s1')
    expect((await store.get(a.id))?.lease?.sessionId).toBe('s1')
  })

  it('用户同意时才接管，接管结果带上被顶掉的那个会话', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    await store.acquireLease(a.id, 's1')

    const taken = await store.acquireLease(a.id, 's2', { takeOver: true })
    expect(taken).toMatchObject({ ok: true })
    expect(taken && taken.ok ? taken.previous?.sessionId : '').toBe('s1')
    expect((await store.get(a.id))?.lease?.sessionId).toBe('s2')
  })

  it('同一会话重复申请是幂等的，不刷新起始时间', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    await store.acquireLease(a.id, 's1')
    const since = (await store.get(a.id))?.lease?.since

    const again = await store.acquireLease(a.id, 's1')
    expect(again).toMatchObject({ ok: true, previous: null })
    expect((await store.get(a.id))?.lease?.since).toBe(since)
  })

  it('释放只放开自己那份，不误清别的会话', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    await store.acquireLease(a.id, 's1')

    expect(await store.releaseLease(a.id, 's2')).toBe(false)
    expect((await store.get(a.id))?.lease?.sessionId).toBe('s1')
    expect(await store.releaseLease(a.id, 's1')).toBe(true)
    expect((await store.get(a.id))?.lease).toBeNull()
    // 端口/绑定不受租约影响：释放只是「我不在操作了」。
    expect((await store.get(a.id))?.port).toBe(a.port)
  })

  it('会话消失时租约跟着释放，绑定也一起摘掉', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    await store.bind('s1', a.id)
    await store.acquireLease(a.id, 's1')

    await store.releaseSessions(['s1'])
    const after = await store.get(a.id)
    expect(after?.lease).toBeNull()
    expect(after?.sessions).toEqual([])

    // 启动对账走的是另一条路，同样不能留下指向不存在会话的租约。
    await store.bind('s2', a.id)
    await store.acquireLease(a.id, 's2')
    await store.reconcileSessions(['alive'])
    expect((await store.get(a.id))?.lease).toBeNull()
  })

  it('改名字/改端口不会把占用者抹掉', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    await store.acquireLease(a.id, 's1')

    const renamed = await store.upsert({ id: a.id, platform: 'xiaohongshu', label: '新名字' })
    expect(renamed.label).toBe('新名字')
    expect(renamed.lease?.sessionId).toBe('s1')
  })
})

describe('旧数据兼容：盘上没有 authAccountName 字段', () => {
  it('缺字段的账号被补成空串，能正常列出且保留登记名', async () => {
    const { store, dir } = await freshStore()
    // 旧版本写入的形状：整份文件没有 authAccountName / authCheckedAt。
    await writeFile(
      join(dir, 'browser-accounts.json'),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: 'xiaohongshu-old1',
            platform: 'xiaohongshu',
            label: '爪爪宠记｜宠物店经营笔记',
            browser: 'edge',
            profileDir: join(dir, 'browser-profiles', 'xhs-profile-a'),
            port: 9335,
            loginUrl: 'https://creator.xiaohongshu.com/',
            notes: '',
            sessions: [],
            createdAt: '2026-11-20T00:00:00.000Z',
            lastOpenedAt: '',
            authState: 'signed-in',
            lease: null,
          },
        ],
      }),
      'utf8',
    )

    const listed = await store.list()
    expect(listed).toHaveLength(1)
    // 用非空断言：length 已在上一行钉住，但 tsconfig 开了 noUncheckedIndexedAccess。
    const first = listed[0]!
    expect(first.label).toBe('爪爪宠记｜宠物店经营笔记')
    // 关键：昵称归一成空串，而不是 undefined，界面层才能安全 .trim()。
    expect(first.authAccountName).toBe('')
    expect(first.authCheckedAt).toBe('')
  })

  it('旧账号被改名/改端口后，不会被写上 undefined 昵称', async () => {
    const { store, dir } = await freshStore()
    const account = await store.upsert({ platform: 'xiaohongshu', label: '旧号' })
    // 模拟「升级前落的老记录」：直接抹掉盘上的昵称字段。
    const file = join(dir, 'browser-accounts.json')
    const parsed = JSON.parse(await readFile(file, 'utf8')) as {
      accounts: Record<string, unknown>[]
    }
    for (const item of parsed.accounts) delete item.authAccountName
    await writeFile(file, JSON.stringify(parsed), 'utf8')

    const renamed = await store.upsert({ id: account.id, label: '新名字' })
    expect(renamed.label).toBe('新名字')
    expect(renamed.authAccountName).toBe('')
    // 只改名字不能顺手清掉登录态：旧记录里它是 signed-in 之外的 unknown 才该被改。
    expect(typeof renamed.authAccountName).toBe('string')
    const reread = await store.get(account.id)
    expect(reread?.authAccountName).toBe('')
  })
})

describe('登录态落盘回显', () => {
  it('markAuth 把状态、时间和窗口里的昵称写进磁盘，冷启动后还能读到', async () => {
    const { store, dir } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: '小红书 A' })
    await store.markAuth(a.id, 'signed-in', '  耀懒的嘿  ')

    // 先看磁盘字节：这是「重启后还在」的唯一依据。
    const raw = JSON.parse(await readFile(join(dir, 'browser-accounts.json'), 'utf8'))
    const saved = raw.accounts.find((item: { id: string }) => item.id === a.id)
    expect(saved.authState).toBe('signed-in')
    expect(saved.authAccountName).toBe('耀懒的嘿')
    expect(saved.authCheckedAt).not.toBe('')

    // 再拿一个全新实例读回（等价冷启动）。
    const reopened = await new BrowserAccountStore(dir).list()
    const again = reopened.find((item) => item.id === a.id)
    expect(again?.authState).toBe('signed-in')
    expect(again?.authAccountName).toBe('耀懒的嘿')
    expect(again?.label).toBe('小红书 A')
  })

  it('这次读不到昵称时保留上次识别到的名字，不抹成空', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    await store.markAuth(a.id, 'signed-in', '耀懒的嘿')
    await store.markAuth(a.id, 'unknown')

    const again = await store.get(a.id)
    expect(again?.authState).toBe('unknown')
    expect(again?.authAccountName).toBe('耀懒的嘿')
  })

  it('空昵称不覆盖已有名字，超长昵称按 40 字截断', async () => {
    const { store } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    await store.markAuth(a.id, 'signed-in', '耀懒的嘿')
    await store.markAuth(a.id, 'signed-in', '   ')
    expect((await store.get(a.id))?.authAccountName).toBe('耀懒的嘿')

    await store.markAuth(a.id, 'signed-in', '名'.repeat(60))
    expect((await store.get(a.id))?.authAccountName).toBe('名'.repeat(40))
  })

  it('不存在的 id 调用 markAuth 不抛错也不写坏文件', async () => {
    const { store, dir } = await freshStore()
    await store.upsert({ platform: 'xiaohongshu', label: 'A' })
    await expect(store.markAuth('no-such-id', 'signed-in', '谁')).resolves.toBeUndefined()
    const raw = JSON.parse(await readFile(join(dir, 'browser-accounts.json'), 'utf8'))
    expect(raw.accounts).toHaveLength(1)
    expect(raw.accounts[0].authState).toBe('unknown')
  })

  it('把登记名改成窗口里的昵称时，会话绑定与登录态都不丢', async () => {
    const { store, dir } = await freshStore()
    const a = await store.upsert({ platform: 'xiaohongshu', label: 'xhs-browser-profile' })
    await store.bind('s1', a.id)
    await store.markAuth(a.id, 'signed-in', '爪爪宠记｜宠物店经营笔记')

    // 「改名为」按钮走的就是这条 upsert 路径：只传 id / platform / label。
    const renamed = await store.upsert({
      id: a.id,
      platform: 'xiaohongshu',
      label: '爪爪宠记｜宠物店经营笔记',
    })
    expect(renamed.label).toBe('爪爪宠记｜宠物店经营笔记')
    expect(renamed.sessions).toEqual(['s1'])
    expect(renamed.authState).toBe('signed-in')
    expect(renamed.authAccountName).toBe('爪爪宠记｜宠物店经营笔记')
    expect(renamed.port).toBe(a.port)
    expect(renamed.profileDir).toBe(a.profileDir)

    // 改完再冷启动读一次：重启后仍是新名字，且会话绑定还在。
    const again = (await new BrowserAccountStore(dir).list()).find((item) => item.id === a.id)
    expect(again?.label).toBe('爪爪宠记｜宠物店经营笔记')
    expect(again?.sessions).toEqual(['s1'])
  })
})

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserAccountStore, discoverProfileDirs, normalizeProfileDir } from '../src/main/browser/accounts'
import { platformFromProfileDir } from '../src/shared/browser-accounts'

const roots: string[] = []

async function freshDir(tag: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `pilot-profile-${tag}-`))
  roots.push(dir)
  return dir
}

/** 造一个「Chromium 写过」的目录：只有带这些结构的目录才会被认成 profile。 */
async function makeProfile(dir: string, cookies = 'x'): Promise<void> {
  await mkdir(join(dir, 'Default', 'Network'), { recursive: true })
  await writeFile(join(dir, 'Default', 'Network', 'Cookies'), cookies)
  await writeFile(join(dir, 'Local State'), '{}')
}

afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('从目录名猜平台', () => {
  it('认得常见的登录态目录名', () => {
    expect(platformFromProfileDir('E:/w/tmp/xhs-profile-b')).toBe('xiaohongshu')
    expect(platformFromProfileDir('E:/w/tmp/xhs-browser-profile')).toBe('xiaohongshu')
    expect(platformFromProfileDir('C:/u/douyin-profile')).toBe('douyin')
  })

  it('认不出就返回空串，不硬猜成某个平台', () => {
    // 认错平台会把内容发到另一个网站去，宁可让用户填一次。
    expect(platformFromProfileDir('E:/w/tmp/profile-a')).toBe('')
  })
})

describe('发现未登记的登录态目录', () => {
  it('只收名字含 profile 且真的被 Chromium 写过的目录', async () => {
    const ws = await freshDir('ws')
    const tmp = join(ws, 'tmp')
    await makeProfile(join(tmp, 'xhs-profile-b'))
    await mkdir(join(tmp, 'notes'), { recursive: true })
    // 名字像 profile 但没有任何 Chromium 结构：不算。
    await mkdir(join(tmp, 'empty-profile'), { recursive: true })

    const found = await discoverProfileDirs([{ dir: tmp, source: 'manbu-agent-workspace' }])
    expect(found.map((item) => item.profileDir)).toEqual([join(tmp, 'xhs-profile-b')])
    expect(found[0]?.platform).toBe('xiaohongshu')
    expect(found[0]?.platformLabel).toBe('小红书')
    expect(found[0]?.source).toBe('manbu-agent-workspace')
    expect(found[0]?.modifiedAt).not.toBe('')
  })

  it('已经登记过的目录不再当作候选（否则会一直被提示导入）', async () => {
    const ws = await freshDir('ws')
    const tmp = join(ws, 'tmp')
    const dir = join(tmp, 'xhs-profile-b')
    await makeProfile(dir)

    const found = await discoverProfileDirs([{ dir: tmp, source: 'ws' }], [dir])
    expect(found).toEqual([])
  })

  it('大小写与斜杠不同也算同一个目录', async () => {
    const ws = await freshDir('ws')
    const tmp = join(ws, 'tmp')
    const dir = join(tmp, 'xhs-profile-b')
    await makeProfile(dir)

    const same = 'E:/x/XHS-PROFILE-B'
    expect(normalizeProfileDir(same)).toBe('e:/x/xhs-profile-b')
    const found = await discoverProfileDirs([{ dir: tmp, source: 'ws' }], [same.replace('E:/x', tmp.replace(/\\/g, '/'))])
    expect(found).toEqual([])
  })

  it('扫描根本身叫 browser-profiles 时，子目录名不必含 profile', async () => {
    // 应用数据的 browser-profiles/<id>/ 与 zhua-zhua 的 tmp/browser-profiles/zhihu/
    // 都是这种形状：容器名已经说明了一切。
    const ws = await freshDir('ws')
    const root = join(ws, 'browser-profiles')
    await makeProfile(join(root, 'zhihu'))
    await makeProfile(join(root, 'baijiahao'))

    const found = await discoverProfileDirs([{ dir: root, source: 'ws' }])
    expect(found.map((item) => item.profileDir).sort()).toEqual(
      [join(root, 'baijiahao'), join(root, 'zhihu')].sort(),
    )
  })

  it('扫描根不叫 profile 时，仍然要求子目录名带 profile', async () => {
    const ws = await freshDir('ws')
    // 临时目录本身的 basename 含 profile，这里再包一层，才能验证真实的
    // 「工作区 tmp/」场景：tmp 不叫 profile，子目录必须自己带 profile 字样。
    const tmp = join(ws, 'tmp')
    await mkdir(tmp, { recursive: true })
    await makeProfile(join(tmp, 'zhihu'))
    const found = await discoverProfileDirs([{ dir: tmp, source: 'ws' }])
    expect(found).toEqual([])
  })

  it('扫描根不存在时安静返回空数组', async () => {
    const found = await discoverProfileDirs([{ dir: 'Z:/definitely/not/here', source: 'x' }])
    expect(found).toEqual([])
  })

  it('多个扫描根合并去重，同一优先级内最近写入的排前面', async () => {
    const a = await freshDir('a')
    const b = await freshDir('b')
    // 两个目录都推不出平台，才能单独验证“写入时间优先”这条规则，
    // 不被“平台已知优先”掩盖。
    const first = join(a, 'profile-a')
    const second = join(b, 'profile-b')
    await makeProfile(first)
    await new Promise((resolve) => setTimeout(resolve, 30))
    await makeProfile(second)

    const found = await discoverProfileDirs([
      { dir: a, source: 'ws-a' },
      { dir: b, source: 'ws-b' },
      { dir: a, source: 'ws-a' },
    ])
    expect(found).toHaveLength(2)
    const dirs = found.map((item) => normalizeProfileDir(item.profileDir))
    expect(new Set(dirs).size).toBe(2)
    expect(dirs).toEqual([normalizeProfileDir(second), normalizeProfileDir(first)])
    const times = found.map((item) => item.modifiedAt)
    expect([...times].sort().reverse()).toEqual(times)
  })

  it('tmp/browser-profiles/<平台> 这种再套一层的容器也能扫到', async () => {
    // zhua-zhua 的登录态就是这个形状：容器自己不是 profile，
    // 只看一层会什么都扫不到；它的子目录名也不带 profile。
    const ws = await freshDir('ws')
    const tmp = join(ws, 'tmp')
    const container = join(tmp, 'browser-profiles')
    await makeProfile(join(container, 'zhihu'))
    await makeProfile(join(container, 'toutiao'))

    const found = await discoverProfileDirs([{ dir: tmp, source: 'ws' }])
    expect(found.map((item) => item.profileDir).sort()).toEqual(
      [join(container, 'toutiao'), join(container, 'zhihu')].sort(),
    )
    expect(found.map((item) => item.platform).sort()).toEqual(['toutiao', 'zhihu'])
    // 容器自己不能当成一个登录态目录混进来。
    expect(found.some((item) => item.profileDir === container)).toBe(false)
  })

  it('能推断出平台的候选排在推不出平台的前面', async () => {
    // tmp 下往往堆着历史 UI 测试的 edge-profile 之类：它们确实有登录态，
    // 但说不出平台。不排后面就会把真正要的那几条洗下去。
    const ws = await freshDir('ws')
    const tmp = join(ws, 'tmp')
    await makeProfile(join(tmp, 'edge-profile'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    await makeProfile(join(tmp, 'xhs-profile-b'))

    const found = await discoverProfileDirs([{ dir: tmp, source: 'ws' }])
    expect(found.map((item) => item.platform)).toEqual(['xiaohongshu', ''])
  })

  it('cookie 库里有会话 cookie 名时标出「含登录凭据」，没有则是 0', async () => {
    // 「我明明登录过」这个疑问靠这一条回答：cookie 的值是加密的，
    // 但域名与 cookie 名是明文，足以证明这份目录里登过号。
    const ws = await freshDir('ws')
    const tmp = join(ws, 'tmp')
    await makeProfile(join(tmp, 'xhs-profile-b'), 'xiaohongshu.com web_session')
    await makeProfile(join(tmp, 'douyin-profile'), 'plain cookie-jar')

    const found = await discoverProfileDirs([{ dir: tmp, source: 'ws' }])
    const xhs = found.find((item) => item.platform === 'xiaohongshu')
    const douyin = found.find((item) => item.platform === 'douyin')
    expect(xhs?.sessionCookies).toBeGreaterThan(0)
    expect(douyin?.sessionCookies).toBe(0)
  })

  it('有登录凭据的候选排在最前面，即使它更早写入', async () => {
    const ws = await freshDir('ws')
    const tmp = join(ws, 'tmp')
    const dead = join(tmp, 'sohu-profile')
    await makeProfile(dead, 'no-session-here')
    await new Promise((resolve) => setTimeout(resolve, 30))
    await makeProfile(join(tmp, 'baijiahao-profile'), 'BDUSS')

    const found = await discoverProfileDirs([{ dir: tmp, source: 'ws' }])
    expect(found.map((item) => item.platform)).toEqual(['baijiahao', 'sohu'])
  })
})

describe('导入时不允许两个账号共用一份 profile', () => {
  it('profileDir 冲突时拒绝写入，并指出已被哪个账号占用', async () => {
    const dir = await freshDir('store')
    const store = new BrowserAccountStore(dir)
    const shared = join(dir, 'xhs-profile-b')
    await makeProfile(shared)

    await store.upsert({ platform: '小红书', label: '号A', profileDir: shared })
    await expect(store.upsert({ platform: '小红书', label: '号B', profileDir: shared })).rejects.toThrow(
      /号A/,
    )
    expect((await store.list()).map((item) => item.label)).toEqual(['号A'])
  })

  it('大小写或斜杠不同的同一目录同样算冲突', async () => {
    const dir = await freshDir('store')
    const store = new BrowserAccountStore(dir)
    const shared = join(dir, 'xhs-profile-b')
    await makeProfile(shared)
    await store.upsert({ platform: '小红书', label: '号A', profileDir: shared })

    const again = shared.replace(/\\/g, '/').toUpperCase()
    await expect(store.upsert({ platform: '小红书', label: '号B', profileDir: again })).rejects.toThrow(
      /占用/,
    )
  })

  it('同一条账号改 label 时不算和自己冲突', async () => {
    const dir = await freshDir('store')
    const store = new BrowserAccountStore(dir)
    const shared = join(dir, 'xhs-profile-b')
    await makeProfile(shared)
    const first = await store.upsert({ platform: '小红书', label: '号A', profileDir: shared })

    const renamed = await store.upsert({ id: first.id, label: '号A改名' })
    expect(renamed.label).toBe('号A改名')
    expect(renamed.profileDir).toBe(shared)
  })
})

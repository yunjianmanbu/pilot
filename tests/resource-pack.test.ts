/**
 * 插件 / 应用的「勾选导出 → 导入到另一台机器」往返。
 *
 * 这份测试盯着三件真会出问题的事：
 *   1. 勾选只导出选中的那几条——不能把整个 `.pilot/plugins` 塞进包里；
 *   2. 包里带不走的东西（`node_modules`、`.state` 业务数据、`.keys` 签名私钥）
 *      必须留在原地，否则用户的账本数据会跟着包外流；
 *   3. 导入后是真落盘：读磁盘字节断言，而不是只看函数返回值；同名冲突默认
 *      不覆盖，`force=true` 才替换。
 */
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PLUGIN_API_VERSION } from '../src/main/plugins/manifest'
import { exportResources, importResourcePack } from '../src/main/plugins/transfer'
import { pilotAppsRoot, pilotPluginsRoot } from '../src/main/pilot-home'
import { pluginDirFor } from '../src/main/plugins/studio'

const cleanups: string[] = []

/**
 * 插件和应用都跟人走（`~/.pilot/plugins`、`~/.pilot/apps`），与工作区无关。
 * 这两个目录由测试自己的 `PILOT_HOME` 隔离，但同一个文件里的用例会互相看得见
 * 对方装的插件，所以每个用例开头把两个目录清空。
 */
beforeEach(async () => {
  for (const root of [pilotPluginsRoot(), pilotAppsRoot()]) {
    if (!root) continue
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(dir)
  return dir
}

function manifestFor(id: string, name = id): string {
  return JSON.stringify({ id, name, api: PLUGIN_API_VERSION, entry: 'index.mjs', routes: [] }, null, 2)
}

/** 一个已安装的插件：`~/.pilot/plugins/<id>`（插件跟人走，不再落在工作区里）。 */
async function seedPlugin(
  workspace: string,
  id: string,
  entryBody = `export default { id: '${id}' }\n`,
): Promise<string> {
  const dir = pluginDirFor(workspace, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'plugin.json'), manifestFor(id))
  await writeFile(join(dir, 'index.mjs'), entryBody)
  return dir
}

/** 一个已安装的小程序应用：`~/.pilot/apps/<id>`（应用跟人走，不再落在工作区里）。 */
async function seedApp(workspace: string, id: string, title: string): Promise<string> {
  // 应用的根由 `PILOT_HOME` 决定（`tests/setup-pilot-home.ts` 指向临时目录），
  // 所以这里的 `workspace` 只用于签名范围，目录不从它推导。
  await mkdir(workspace, { recursive: true })
  const root = pilotAppsRoot()
  if (!root) throw new Error('测试环境没有 PILOT_HOME，应用根取不到')
  const dir = join(root, id)
  cleanups.push(dir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'plugin.json'), manifestFor(id, title))
  await writeFile(join(dir, 'index.mjs'), 'export default {}\n')
  await writeFile(join(dir, 'app.json'), JSON.stringify({ id, title, type: 'mini' }, null, 2))
  return dir
}

async function openZip(file: string): Promise<JSZip> {
  return JSZip.loadAsync(await readFile(file))
}

describe('资源包导出', () => {
  it('只打勾选的条目，清单记录种类与名称', async () => {
    const workspace = await tempDir('pilot-pack-ws-')
    const out = await tempDir('pilot-pack-out-')
    await seedPlugin(workspace, 'alpha', 'export default { id: "alpha" }\n')
    await seedPlugin(workspace, 'beta')
    await seedApp(workspace, 'shop', '小店')

    const target = join(out, 'picked.zip')
    const result = await exportResources({
      workspace,
      items: [
        { kind: 'plugin', id: 'alpha' },
        { kind: 'app', id: 'shop' },
      ],
      targetPath: target,
    })

    expect(result.count).toBe(2)
    expect(result.items).toEqual(['plugin/alpha', 'app/shop'])
    expect(result.skipped).toEqual([])
    expect(existsSync(target)).toBe(true)
    expect(result.bytes).toBeGreaterThan(0)

    const zip = await openZip(target)
    expect(zip.file('plugin/alpha/index.mjs')).not.toBeNull()
    expect(zip.file('app/shop/app.json')).not.toBeNull()
    // 没勾的、以及包里不该有的目录
    expect(zip.file('plugin/beta/index.mjs')).toBeNull()

    const pack = JSON.parse(await zip.file('pack.json')!.async('string')) as {
      format: string
      version: number
      items: { kind: string; id: string; name: string }[]
    }
    expect(pack.format).toBe('pilot-resource-pack')
    expect(pack.version).toBe(1)
    expect(pack.items.map((item) => `${item.kind}/${item.id}`)).toEqual(['plugin/alpha', 'app/shop'])
    expect(pack.items[1]!.name).toBe('小店')
  })

  it('包外流目录留在原地：node_modules / .state / .keys 不进包', async () => {
    const workspace = await tempDir('pilot-pack-skip-')
    const out = await tempDir('pilot-pack-skip-out-')
    const dir = await seedPlugin(workspace, 'alpha')
    for (const rel of ['node_modules/dep/index.js', '.state/ledger.json', '.keys/sign.pem']) {
      await mkdir(join(dir, rel, '..'), { recursive: true })
      await writeFile(join(dir, rel), 'x')
    }
    await mkdir(join(dir, 'lib'), { recursive: true })
    await writeFile(join(dir, 'lib', 'util.mjs'), 'export const n = 1\n')

    const target = join(out, 'clean.zip')
    await exportResources({ workspace, items: [{ kind: 'plugin', id: 'alpha' }], targetPath: target })

    const zip = await openZip(target)
    expect(zip.file('plugin/alpha/lib/util.mjs')).not.toBeNull()
    for (const rel of ['node_modules/dep/index.js', '.state/ledger.json', '.keys/sign.pem']) {
      expect(zip.file(`plugin/alpha/${rel}`)).toBeNull()
    }
  })

  it('没有勾选、条目不在工作区时给出明确错误', async () => {
    const workspace = await tempDir('pilot-pack-empty-')
    const out = await tempDir('pilot-pack-empty-out-')
    await expect(
      exportResources({ workspace, items: [], targetPath: join(out, 'x.zip') }),
    ).rejects.toThrow('请先勾选要导出的插件或应用')
    await expect(
      exportResources({
        workspace,
        items: [{ kind: 'plugin', id: 'ghost' }],
        targetPath: join(out, 'y.zip'),
      }),
    ).rejects.toThrow('没有可导出的内容')
  })
})

describe('资源包导入', () => {
  it('往返后文件内容一致，应用仍按应用安装', async () => {
    const source = await tempDir('pilot-pack-src-')
    const out = await tempDir('pilot-pack-rt-out-')
    const body = 'export default { id: "alpha", ping: 42 }\n'
    await seedPlugin(source, 'alpha', body)
    await seedApp(source, 'shop', '小店')
    const target = join(out, 'rt.zip')
    await exportResources({
      workspace: source,
      items: [
        { kind: 'plugin', id: 'alpha' },
        { kind: 'app', id: 'shop' },
      ],
      targetPath: target,
    })

    const other = await tempDir('pilot-pack-dst-')
    // 应用跟人走：同一台机器上两个工作区共享 `~/.pilot/apps`，导出时就已把
    // `shop` 装在那里。这里等价于「换一台机器导入」，所以显式覆盖；
    // 不覆盖就报冲突的行为由下面那条用例盯着。
    const result = await importResourcePack({ workspace: other, sourcePath: target, force: true })

    expect(result.failed).toEqual([])
    expect(result.imported.map((item) => `${item.kind}/${item.id}`).sort()).toEqual([
      'app/shop',
      'plugin/alpha',
    ])
    // 真落盘：两者都跟人走，插件写进 `~/.pilot/plugins`，应用写进 `~/.pilot/apps`
    expect(await readFile(join(pluginDirFor(other, 'alpha'), 'index.mjs'), 'utf8')).toBe(body)
    const spec = JSON.parse(
      await readFile(join(pilotAppsRoot(), 'shop', 'app.json'), 'utf8'),
    ) as { title: string }
    expect(spec.title).toBe('小店')
  })

  it('同名冲突默认不覆盖，force=true 才替换', async () => {
    const source = await tempDir('pilot-pack-conflict-src-')
    const out = await tempDir('pilot-pack-conflict-out-')
    await seedPlugin(source, 'alpha', 'export default { v: 2 }\n')
    const target = join(out, 'v2.zip')
    await exportResources({ workspace: source, items: [{ kind: 'plugin', id: 'alpha' }], targetPath: target })

    const dst = await tempDir('pilot-pack-conflict-dst-')
    await seedPlugin(dst, 'alpha', 'export default { v: 1 }\n')
    const entry = join(pluginDirFor(dst, 'alpha'), 'index.mjs')

    const first = await importResourcePack({ workspace: dst, sourcePath: target })
    expect(first.imported).toEqual([])
    expect(first.failed).toHaveLength(1)
    expect(first.failed[0]!.error).toContain('已经安装过')
    expect(await readFile(entry, 'utf8')).toBe('export default { v: 1 }\n')

    const forced = await importResourcePack({ workspace: dst, sourcePath: target, force: true })
    expect(forced.imported.map((item) => item.id)).toEqual(['alpha'])
    expect(await readFile(entry, 'utf8')).toBe('export default { v: 2 }\n')
  })

  it('直接从目录导入（不必先打成 zip）', async () => {
    const source = await tempDir('pilot-pack-dir-src-')
    const installed = await seedPlugin(source, 'alpha')
    // 源不再抄一份：插件现在装在 `~/.pilot/plugins`，再拿那个目录当源就成了
    // 往自己身上装。把已装的插件复制成一个独立目录，才等价于「从客户给的目录导入」。
    const pluginDir = join(await tempDir('pilot-pack-dir-picked-'), 'alpha')
    await cp(installed, pluginDir, { recursive: true })
    const dst = await tempDir('pilot-pack-dir-dst-')
    await rm(installed, { recursive: true, force: true })

    const result = await importResourcePack({ workspace: dst, sourcePath: pluginDir })
    expect(result.failed).toEqual([])
    expect(result.imported[0]!.id).toBe('alpha')
    expect(existsSync(join(pluginDirFor(dst, 'alpha'), 'plugin.json'))).toBe(true)
  })

  it('不是资源包的 zip 会说明缺清单，而不是静默成功', async () => {
    const dst = await tempDir('pilot-pack-bad-dst-')
    const zip = new JSZip()
    zip.file('readme.txt', 'not a pack')
    const bad = join(await tempDir('pilot-pack-bad-src-'), 'bad.zip')
    await writeFile(bad, await zip.generateAsync({ type: 'nodebuffer' }))

    const result = await importResourcePack({ workspace: dst, sourcePath: bad })
    expect(result.imported).toEqual([])
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0]!.error).toContain('plugin.json')
  })
})

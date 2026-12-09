import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseAppSpec } from '../src/main/plugins/app-spec'
import { createPlugin, pluginOverview } from '../src/main/plugins/studio'

/**
 * 应用与插件是两类东西：插件扩展客户端能力，应用是一套独立业务。
 * 这条边界最容易在「创建」这一步失守——只要脚手架把 app.json 也写进插件目录，
 * 用户就会在插件页看到一个没有界面的业务条目。这里钉住三件事：
 * 目录分开、产物不同、插件模板列表里不出现应用模板。
 */

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-app-scaffold-'))
  cleanups.push(dir)
  return dir
}

/**
 * Minimal stand-in for the plugin host: the generated entry is an ordinary
 * Node child that speaks newline-delimited JSON-RPC, so the test can drive it
 * exactly the way `runtime.ts` does.
 */
class EntryProcess {
  private child: ChildProcessWithoutNullStreams
  private buffer = ''
  private seq = 0
  private pending = new Map<number, (value: unknown) => void>()

  constructor(entry: string) {
    this.child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk
      let index = this.buffer.indexOf('\n')
      while (index >= 0) {
        const line = this.buffer.slice(0, index)
        this.buffer = this.buffer.slice(index + 1)
        index = this.buffer.indexOf('\n')
        if (!line.trim()) continue
        const message = JSON.parse(line) as { id: number; result?: unknown; error?: unknown }
        const settle = this.pending.get(message.id)
        if (!settle) continue
        this.pending.delete(message.id)
        settle(message.error ?? message.result)
      }
    })
  }

  call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = ++this.seq
    return new Promise((resolve) => {
      this.pending.set(id, resolve)
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  close(): void {
    this.child.stdin.end()
    this.child.kill()
  }
}

/**
 * 应用跟人走：每个用例给它一个独立的应用根（`PILOT_HOME`）。
 * 不隔离的话，同一个 `my-records` 会在第二个用例里撞上「这个目录已经有
 * plugin.json」，而报错的都是断言而不是功能。
 */
async function isolateApps(): Promise<string> {
  const home = join(await tempDir(), '.pilot')
  process.env['PILOT_HOME'] = home
  return join(home, 'apps')
}

describe('createPlugin(kind: "app")', () => {
  it('writes a mini app into the global apps root with a parseable app.json', async () => {
    const workspace = await tempDir()
    const apps = await isolateApps()
    const created = await createPlugin({
      kind: 'app',
      workspace,
      targetDir: '',
      id: 'my-records',
      name: '我的记录本',
      description: '记一笔',
      template: 'app',
      sign: true,
    })

    expect(created.dir).toBe(join(apps, 'my-records'))
    expect(created.files).toContain('app.json')
    expect(created.files).toContain('plugin.json')
    expect(created.signed).toBe(true)

    const names = await readdir(created.dir)
    expect(names).toContain('app.json')

    // 生成的 app.json 必须能被电脑端自己的窄协议解析，否则手机端拿到的
    // 就是一份「装上了但打不开」的应用。
    const spec = parseAppSpec(JSON.parse(await readFile(join(created.dir, 'app.json'), 'utf8')))
    expect(spec.id).toBe('my-records')
    expect(spec.title).toBe('我的记录本')
    expect(spec.home.route).toBe('home')
    expect(spec.actions.map((action) => action.id)).toEqual(['record'])

    // 清单里的 id 要和 app.json 一致：parseAppSpec 的这个约束是手机端
    // 按 id 取 spec 的基础。
    const manifest = JSON.parse(await readFile(join(created.dir, 'plugin.json'), 'utf8'))
    expect(manifest.id).toBe('my-records')
    expect(manifest.routes.map((route: { path: string }) => route.path)).toEqual(['home', 'record'])
  })

  it('keeps plugins free of app.json and defaults them to a plugin template', async () => {
    const workspace = await tempDir()
    const target = await tempDir()
    const created = await createPlugin({
      kind: 'plugin',
      workspace,
      targetDir: target,
      id: 'my-plugin',
      name: '我的插件',
      description: '给客户端加一个接口',
      // 调用方误传应用模板时不能写出一份「插件目录里的应用」。
      template: 'app',
      sign: false,
    })

    expect(created.dir).toBe(target)
    expect(created.files).not.toContain('app.json')
    await expect(stat(join(target, 'app.json'))).rejects.toThrow()
  })

  it('does not list the app template on the plugins page', async () => {
    const workspace = await tempDir()
    await mkdir(join(workspace, '.pilot'), { recursive: true })
    const overview = await pluginOverview(workspace)
    expect(overview.templates.map((template) => template.id)).toEqual(['http', 'session', 'webhook'])
  })

  it('runs the generated entry: activate, home, record, home', async () => {
    const workspace = await tempDir()
    const state = await tempDir()
    await isolateApps()
    const created = await createPlugin({
      kind: 'app',
      workspace,
      targetDir: '',
      id: 'my-records',
      name: '我的记录本',
      description: '',
      template: 'app',
      sign: false,
    })

    const entry = new EntryProcess(join(created.dir, 'index.mjs'))
    try {
      const activated = (await entry.call('plugin.activate', {
        api: 1,
        stateDir: state,
        plugin: { id: 'my-records' },
      })) as { ok?: boolean; plugin?: string }
      expect(activated.ok).toBe(true)
      expect(activated.plugin).toBe('my-records')

      const empty = (await entry.call('plugin.request', {
        route: { method: 'POST', path: 'home' },
        body: {},
      })) as { status: number; body: { items: unknown[]; empty: { title: string } } }
      expect(empty.status).toBe(200)
      expect(empty.body.items).toEqual([])
      expect(empty.body.empty.title).toBeTruthy()

      // 手机端把 money 字段转成分再发：-12.5 元 = -1250 分。
      const written = (await entry.call('plugin.request', {
        route: { method: 'POST', path: 'record' },
        body: { cents: -1250, note: '买菜', requestId: 'req-1' },
      })) as { status: number; body: { record: { id: number } } }
      expect(written.status).toBe(201)

      // 同一个 requestId 再发一次：网络超时后用户重按不能重复记账。
      const duplicate = (await entry.call('plugin.request', {
        route: { method: 'POST', path: 'record' },
        body: { cents: -1250, note: '买菜', requestId: 'req-1' },
      })) as { status: number; body: { duplicated?: boolean } }
      expect(duplicate.body.duplicated).toBe(true)

      const after = (await entry.call('plugin.request', {
        route: { method: 'POST', path: 'home' },
        body: {},
      })) as { body: { items: { title: string; amount: string }[] } }
      expect(after.body.items).toHaveLength(1)
      expect(after.body.items[0]?.title).toBe('买菜')
      expect(after.body.items[0]?.amount).toBe('-¥12.50')
    } finally {
      entry.close()
    }

    // 落盘断言：账本是追加写的一行一条，换设备后从这里重放。
    const rows = (await readFile(join(state, 'records.jsonl'), 'utf8')).trim().split('\n')
    expect(rows).toHaveLength(1)
    expect(JSON.parse(rows[0] ?? '{}').cents).toBe(-1250)
  })

  it('refuses a mini app id that is not a clean slug', async () => {
    const workspace = await tempDir()
    await expect(
      createPlugin({
        kind: 'app',
        workspace,
        targetDir: '',
        id: 'My Records',
        name: '我的记录本',
        description: '',
        template: 'app',
        sign: false,
      }),
    ).rejects.toThrow(/id/)
  })
})

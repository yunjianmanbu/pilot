// 患者登记应用：真正装好的那份应用（`~/.pilot/apps/patient-intake`，旧版本在工作区
// `.pilot/apps` 里），由宿主 PluginHost 加载、鉴权并调路由——和手机端 apps.call 走同一条链路。
//
// 这个测试把已安装的应用**复制**到临时主目录里再跑：既验证真产物，又不在
// 跑测试这台机器的用户目录里写授权与患者数据。未安装时跳过。
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PluginHost } from '../src/main/plugins/runtime'
import { appHostOptions, setAppVisionProvider } from '../src/main/plugins/shared'
import { pilotAppsRoot } from '../src/main/pilot-home'
import { handleAppsRequest } from '../src/main/companion/handlers/apps'
import type { CompanionServer } from '../src/main/companion/server'
import type { StoredPhone } from '../src/main/companion/types'

const workspace = join(__dirname, '..', '..', '..')

/** 应用跟人走（`~/.pilot/apps`），旧安装位置仍是兼容回退。 */
function installedDir(): string {
  const global = pilotAppsRoot()
  const candidates = [
    global ? join(global, 'patient-intake') : '',
    join(workspace, '.pilot', 'apps', 'patient-intake'),
  ]
  for (const dir of candidates) {
    if (dir && existsSync(join(dir, 'plugin.json')) && existsSync(join(dir, 'index.mjs'))) return dir
  }
  return ''
}

const sourceDir = installedDir()
const hasApp = sourceDir !== ''

const cleanups: string[] = []
const hosts: PluginHost[] = []
const originalHome = process.env['PILOT_HOME']

afterEach(async () => {
  // 识别能力是进程级的：不清回 null，下一个用例会误以为自己配了模型。
  setAppVisionProvider(null)
  if (originalHome === undefined) delete process.env['PILOT_HOME']
  else process.env['PILOT_HOME'] = originalHome
  while (hosts.length) await hosts.pop()?.stopAll()
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

describe.skipIf(!hasApp)('patient-intake app (installed copy)', () => {
  async function host(): Promise<{ instance: PluginHost; stateRoot: string }> {
    const stateRoot = await mkdtemp(join(tmpdir(), 'patient-intake-state-'))
    cleanups.push(stateRoot)
    // 先把应用复制进一个临时「人」的目录，随后的一切读写都落在这份副本上。
    const home = `${stateRoot}-home`
    const appsDir = join(home, 'apps')
    await mkdir(appsDir, { recursive: true })
    await cp(sourceDir, join(appsDir, 'patient-intake'), { recursive: true })
    process.env['PILOT_HOME'] = home
    const instance = new PluginHost({ ...appHostOptions(), stateRoot, signaturePolicy: 'warn' })
    hosts.push(instance)
    await instance.reload()
    // 授权走真实链路：写进临时主目录的 grants.json，再让宿主重读。
    await instance.setGrant('patient-intake', {
      enabled: true,
      permissions: ['patient:read', 'patient:write', 'host:ai'],
    })
    await instance.reload()
    return { instance, stateRoot }
  }

  /** 包一层：测试里只关心 route 与 body，其余按宿主约定补齐。 */
  function call(
    instance: PluginHost,
    path: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown }> {
    return instance.request('patient-intake', {
      route: { method: 'POST', path },
      session: null,
      body,
      query: {},
      token: null,
    })
  }

  it('enables through the real grant and serves every declared route', async () => {
    const { instance, stateRoot } = await host()
    const created = await call(instance, 'record', {
      requestId: 'host-check-0001',
      name: '测试患者',
      sex: '女',
      age: 28,
      visitDate: '2026-12-03',
      symptoms: '腰痛一周',
    })
    expect(created.status).toBe(201)
    const id = (created.body as { record: { id: string } }).record.id
    expect(id).toMatch(/^pt_/)

    const again = await call(instance, 'record', {
      requestId: 'host-check-0001',
      name: '测试患者',
      symptoms: '腰痛一周',
    })
    expect(again.status).toBe(200)
    expect((again.body as { duplicate: boolean }).duplicate).toBe(true)

    const home = await call(instance, 'home', {})
    expect(home.status).toBe(200)
    const summary = (home.body as { summary: Array<{ label: string; value: string }> }).summary
    expect(summary.map((item) => item.label)).toEqual(['今日', '近七天', '累计'])

    const listed = await call(instance, 'list', { keyword: '腰痛' })
    expect((listed.body as { total: number }).total).toBe(1)

    const removed = await call(instance, 'delete', { id, requestId: 'host-check-0002' })
    expect(removed.status).toBe(200)

    // 落盘：状态目录里的 records.jsonl 必须真有这三行（一条新增、一条删除墓碑）。
    const stateDir = join(stateRoot, 'patient-intake')
    const raw = await readFile(join(stateDir, 'records.jsonl'), 'utf8')
    expect(raw.split('\n').filter(Boolean)).toHaveLength(2)
    expect(raw).toContain('测试患者')
  })

  it('reports the granted permissions and rejects an undeclared route', async () => {
    const { instance } = await host()
    // 先调一次，让宿主真正把子进程拉起来，再看状态
    await call(instance, 'home', {})
    const status = await instance.status()
    const entry = status.plugins.find((item) => item.id === 'patient-intake')
    expect(entry?.granted).toEqual(
      expect.arrayContaining(['patient:read', 'patient:write', 'host:ai']),
    )
    expect(entry?.state).toBe('ready')
    // 未声明的路径不能被凭 id 拼出来：插件自己回 404，而不是执行任意方法
    const bogus = await call(instance, 'drop-all', {})
    expect(bogus.status).toBe(404)
  })

  // 手机端不直连插件：它走 apps.list / apps.get / apps.call，权限来自电脑端授予。
  // 这个用例证明那个域能看见本应用，并且带手机身份也能按 granted 权限调进来。
  it('is reachable from the phone app domain', async () => {
    const { instance } = await host()
    const stub = {
      appPluginHost: () => instance,
      options: { pluginRoot: workspace },
    } as unknown as CompanionServer
    const phone = {
      phoneId: 'test-phone',
      name: 'honor ELI-AN00',
      platform: 'android',
    } as unknown as StoredPhone

    const listed = (await handleAppsRequest(stub, 'apps.list', {}, phone)) as {
      apps: Array<{ id: string; title: string; type: string; enabled: boolean; actions: string[] }>
      available: boolean
    }
    expect(listed.available).toBe(true)
    const app = listed.apps.find((item) => item.id === 'patient-intake')
    expect(app).toMatchObject({ title: '患者登记', type: 'mini', enabled: true })
    expect(app?.actions).toEqual(['拍报告单登记', '手动登记', '补充病史', '新增病种', '停用 / 启用病种', '删除记录'])

    const detail = (await handleAppsRequest(stub, 'apps.get', { pluginId: 'patient-intake' }, phone)) as {
      app: { home: { route: string }; actions: Array<{ id: string; fields: unknown[] }> }
      enabled: boolean
    }
    expect(detail.enabled).toBe(true)
    expect(detail.app.home.route).toBe('home')
    // 手机端画表单只认 app.json 的字段，不能超过宿主上限（8 个动作 / 10 个字段）。
    expect(detail.app.actions.find((action) => action.id === 'record')?.fields).toHaveLength(10)

    const added = (await handleAppsRequest(
      stub,
      'apps.call',
      {
        pluginId: 'patient-intake',
        route: 'record',
        method: 'POST',
        body: { requestId: 'phone-check-0001', name: '手机测试', sex: '男', age: '40', visitDate: '', symptoms: '头痛' },
      },
      phone,
    )) as { ok: boolean; record: { id: string; visitDate: string } }
    expect(added.ok).toBe(true)
    // 空就诊日期由插件补成今天，而不是存成空串。
    expect(added.record.visitDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  // 报告单识别走的是真链路：宿主页面/手机提交图片 → 插件 → host.call →
  // 宿主已配置的模型。这里把模型换成假的，只验「图片确实送到了、结果确实入库了」。
  it('recognises a report photo through host.ai.vision and lands it on disk', async () => {
    const { instance, stateRoot } = await host()
    const seen: string[] = []
    setAppVisionProvider(async (request) => {
      seen.push(request.images[0] ?? '')
      return {
        model: 'test-vision',
        text: JSON.stringify({
          name: '李四',
          sex: '男',
          age: 61,
          report: '市一院生化全套',
          diseases: ['2型糖尿病'],
          labs: [{ name: '空腹血糖', value: '9.1', unit: 'mmol/L', ref: '3.9-6.1' }],
        }),
      }
    })

    const photo = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQ=='
    const scanned = await call(instance, 'scan', { requestId: 'host-scan-0001', photo })
    expect(scanned.status).toBe(201)
    const record = (scanned.body as { record: { name: string; labs: Array<{ flag: string }> } }).record
    expect(record.name).toBe('李四')
    // 9.1 高于 3.9-6.1，插件必须自己判出 H（模型只给数和区间，不算高低）。
    expect(record.labs[0]?.flag).toBe('H')
    // 图片原样到宿主，不做二次压缩：压缩在页面侧已经做过一次。
    expect(seen).toEqual([photo])

    const stateDir = join(stateRoot, 'patient-intake')
    const raw = await readFile(join(stateDir, 'records.jsonl'), 'utf8')
    expect(raw).toContain('李四')
  })

  it('answers 502 and writes nothing when the host has no model', async () => {
    const { instance, stateRoot } = await host()
    const photo = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQ=='
    const scanned = await call(instance, 'scan', { requestId: 'host-scan-0002', photo })
    expect(scanned.status).toBe(502)
    const stateDir = join(stateRoot, 'patient-intake')
    const raw = await readFile(join(stateDir, 'records.jsonl'), 'utf8').catch(() => '')
    expect(raw).not.toContain('李四')
  })
})

import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { installBuiltinPlugin } from '../src/main/plugins/studio'
import { PluginHost } from '../src/main/plugins/runtime'
import { appHostOptions } from '../src/main/plugins/shared'

/**
 * 账本应用是「业务逻辑能不能跑在插件里」的参考实现，所以这里不只断言
 * 接口返回，还要断言钱是怎么算出来的：
 *
 * - 余额不存字段，每次由流水累加 —— 只有这样「余额和明细对不上」才不可能发生；
 * - 每笔写入带 requestId，网络重试不会重复扣款；
 * - 进程重启后余额不变（状态在磁盘上，不在内存里）。
 */

const bundleRoot = join(__dirname, '..', 'builtin-apps')
const cleanups: string[] = []
const hosts: PluginHost[] = []
const originalHome = process.env['PILOT_HOME']

afterEach(async () => {
  if (originalHome === undefined) delete process.env['PILOT_HOME']
  else process.env['PILOT_HOME'] = originalHome
  while (hosts.length) await hosts.pop()?.stopAll()
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

/**
 * 应用跟人走：安装目录与授权都在 `~/.pilot` 下。测试把这个「人」指到临时
 * 工作区里的 `.pilot`，于是装进去的应用、授权与运行状态都随工作区一起删掉，
 * 不会写进跑测试这台机器真实的主目录。
 */
async function tempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-ledger-'))
  cleanups.push(dir)
  process.env['PILOT_HOME'] = join(dir, '.pilot')
  return dir
}

async function startedHost(workspace: string): Promise<PluginHost> {
  await installBuiltinPlugin(workspace, 'ledger', { roots: [bundleRoot], kind: 'app' })
  const host = new PluginHost(appHostOptions())
  hosts.push(host)
  await host.setGrant('ledger', {
    enabled: true,
    permissions: ['ledger:read', 'ledger:write', 'host:notify'],
  })
  await host.activate('ledger')
  return host
}

interface CallResult {
  status: number
  [key: string]: any
}

async function call(
  host: PluginHost,
  path: string,
  body: Record<string, unknown> = {},
): Promise<CallResult> {
  const result = await host.request('ledger', {
    route: { method: 'POST', path },
    session: null,
    body,
    query: {},
  })
  return { status: result.status, ...(result.body as Record<string, unknown>) }
}

/** 插件没有「单卡详情」路由：卡列表里的那一项就是详情（余额由流水算出来）。 */
async function cardOf(host: PluginHost, cardId: string): Promise<Record<string, any>> {
  const result = await call(host, 'cards')
  expect(result.status).toBe(200)
  const card = (result.cards as Array<Record<string, any>>).find((item) => item.id === cardId)
  expect(card, `cards() 里应能找到 ${cardId}`).toBeTruthy()
  return card as Record<string, any>
}

async function openCard(host: PluginHost, body: Record<string, unknown>): Promise<string> {
  const result = await call(host, 'card', body)
  expect(result.status).toBe(200)
  return String(result.card.id)
}

describe('ledger plugin: 储值卡', () => {
  it(
    '余额由流水累加得出，重放的消费不会重复扣款',
    { timeout: 60_000 },
    async () => {
      const workspace = await tempWorkspace()
      const host = await startedHost(workspace)

      // 开卡带 500 元期初金额：余额要有一条 open 流水做来源，不能是「凭空 500」。
      const cardId = await openCard(host, {
        name: '王女士',
        cardType: 'value',
        initialCents: 50_000,
        requestId: 'open-1',
      })
      let card = await cardOf(host, cardId)
      expect(card.cents).toBe(50_000)
      expect(card.balanceText).toBe('¥500.00')
      expect(card.times).toBe(0)

      const first = await call(host, 'consume', {
        cardId,
        cents: 3_500,
        note: '洗牙',
        requestId: 'req-1',
      })
      expect(first.status).toBe(200)
      expect(first.duplicated).toBe(false)
      expect(first.chargedText).toBe('¥35.00')
      expect(first.balance.cents).toBe(46_500)

      // 同一个 requestId 再来一次：返回上一次的结果，账上只少一次钱。
      const replay = await call(host, 'consume', {
        cardId,
        cents: 3_500,
        note: '洗牙',
        requestId: 'req-1',
      })
      expect(replay.status).toBe(200)
      expect(replay.duplicated).toBe(true)
      expect(await cardOf(host, cardId)).toMatchObject({ cents: 46_500 })

      // 余额不足拒绝而不是扣成负数：卡不该被一笔操作直接扣穿。
      const tooMuch = await call(host, 'consume', {
        cardId,
        cents: 100_000,
        requestId: 'req-2',
      })
      expect(tooMuch.status).toBe(409)
      expect(String(tooMuch.error)).toContain('余额不足')
      expect(await cardOf(host, cardId)).toMatchObject({ cents: 46_500 })

      // 充值后余额上去，仍然走同一份流水。
      const recharge = await call(host, 'recharge', {
        cardId,
        cents: 10_000,
        note: '续费',
        requestId: 'req-3',
      })
      expect(recharge.status).toBe(200)
      expect(recharge.balance.cents).toBe(56_500)

      // 冷启动：余额必须来自磁盘，不能是进程里的缓存或内存计数。
      await host.stopAll()
      const reopened = new PluginHost(appHostOptions())
      hosts.push(reopened)
      await reopened.activate('ledger')
      card = await cardOf(reopened, cardId)
      expect(card.cents).toBe(56_500)
      expect(card.balanceText).toBe('¥565.00')

      // 流水条数：开卡 + 期初 + 消费 + 充值 = 4；账上金额与卡余额一致。
      const journal = await call(reopened, 'ledger', { cardId })
      expect(journal.status).toBe(200)
      expect(journal.total).toBe(3)
      expect(journal.entries[0].amount).toBe('+¥100.00')
    },
  )
})

describe('ledger plugin: 次卡与服务项目', () => {
  it(
    '次卡按项目配置扣次，次数不足时拒绝',
    { timeout: 60_000 },
    async () => {
      const workspace = await tempWorkspace()
      const host = await startedHost(workspace)

      // 服务项目维护：一次服务扣几次由项目决定，价格只用于报表口径。
      const project = await call(host, 'project', {
        name: '颈肩推拿',
        priceCents: 12_800,
        times: 2,
        requestId: 'proj-1',
      })
      expect(project.status).toBe(200)
      const projectId = String(project.project.id)

      // 同一个 requestId 再提交一次项目：复用原项目，不再新增一条。
      const again = await call(host, 'project', {
        name: '颈肩推拿',
        priceCents: 12_800,
        times: 2,
        requestId: 'proj-1',
      })
      expect(again.duplicated).toBe(true)
      expect(String(again.project.id)).toBe(projectId)

      const cardId = await openCard(host, {
        name: '李先生次卡',
        cardType: 'count',
        initialTimes: 10,
        requestId: 'open-count',
      })
      let card = await cardOf(host, cardId)
      expect(card.times).toBe(10)
      expect(card.cents).toBe(0)
      expect(card.balanceText).toBe('10 次')

      // 次卡选了项目就不填次数/金额：全部以项目配置为准。
      const consume = await call(host, 'consume', {
        cardId,
        projectId,
        requestId: 'req-count-1',
      })
      expect(consume.status).toBe(200)
      expect(consume.chargedText).toBe('2 次')
      expect(consume.balance).toMatchObject({ times: 8, cents: 0 })

      // 次数不足时拒绝，而不是扣成负数。项目一次要扣 2 次，这张卡只剩 1 次。
      const thinCardId = await openCard(host, {
        name: '吴女士次卡',
        cardType: 'count',
        initialTimes: 1,
        requestId: 'open-thin',
      })
      const oversized = await call(host, 'consume', {
        cardId: thinCardId,
        projectId,
        requestId: 'req-count-2',
      })
      expect(oversized.status).toBe(409)
      expect(String(oversized.error)).toContain('次数不足')
      expect(await cardOf(host, thinCardId)).toMatchObject({ times: 1 })
      expect(await cardOf(host, cardId)).toMatchObject({ times: 8 })

      // 加次走充值路由。
      await call(host, 'recharge', { cardId, times: 5, requestId: 'req-count-3' })
      expect(await cardOf(host, cardId)).toMatchObject({ times: 13, cents: 0 })
    },
  )
})

describe('ledger plugin: 调账与报表', () => {
  it(
    '调账必须写原因，报表按月给出收支与每张卡的余额',
    { timeout: 60_000 },
    async () => {
      const workspace = await tempWorkspace()
      const host = await startedHost(workspace)
      const cardId = await openCard(host, {
        name: '张女士',
        cardType: 'value',
        initialCents: 20_000,
        requestId: 'open-adjust',
      })
      await call(host, 'consume', { cardId, cents: 2_000, note: '护理', requestId: 'a-1' })

      // 调账能直接改钱，没写原因就拒绝：否则以后没人说得清这笔从哪来。
      const noReason = await call(host, 'adjust', { cardId, cents: -1_000, requestId: 'adj-1' })
      expect(noReason.status).toBe(400)
      expect(String(noReason.error)).toContain('原因')

      const adjust = await call(host, 'adjust', {
        cardId,
        cents: -1_000,
        note: '前台误操作冲正',
        requestId: 'adj-2',
      })
      expect(adjust.status).toBe(200)
      expect(adjust.balance.cents).toBe(17_000)

      const report = await call(host, 'report')
      expect(report.status).toBe(200)
      expect(report.months).toHaveLength(1)
      const month = report.months[0]
      // 收入 = 开卡 200 元；支出 = 消费 20 元 + 冲正 10 元。
      // 冲正算进现金流，但不计入消费笔数（count 只数 consume）。
      expect(month.inCents).toBe(20_000)
      expect(month.outCents).toBe(3_000)
      expect(month.count).toBe(1)
      expect(report.cards[0].cardName).toBe('张女士')
      expect(report.cards[0].consumeCount).toBe(1)
      expect(report.cards[0].balance.cents).toBe(17_000)
    },
  )
})

describe('ledger plugin: 落盘', () => {
  it(
    '写入提交进 app.db，重启后首页汇总与卡余额一致',
    { timeout: 60_000 },
    async () => {
      const workspace = await tempWorkspace()
      const host = await startedHost(workspace)
      const cardId = await openCard(host, {
        name: '陈女士',
        cardType: 'value',
        initialCents: 10_000,
        requestId: 'open-disk',
      })
      await call(host, 'consume', { cardId, cents: 1_500, requestId: 'disk-1' })

      // 先停宿主，再读磁盘：证明数据在文件里，而不是只活在插件进程内存中。
      const stateDir = join(workspace, '.pilot', 'plugins', '.state', 'ledger')
      const file = join(stateDir, 'app.db')
      await host.stopAll()
      expect((await stat(file)).size).toBeGreaterThan(0)

      const disk = new DatabaseSync(file)
      const byKind = Object.fromEntries(
        disk
          .prepare('SELECT kind, COUNT(*) AS n FROM row GROUP BY kind')
          .all()
          .map((row) => [String(row.kind), Number(row.n)]),
      )
      // 开卡 1 条 + 期初流水 1 条 + 消费 1 条；卡与流水分开存。
      expect(byKind).toEqual({ card: 1, entry: 2 })
      const summed = disk
        .prepare(
          "SELECT SUM(CASE WHEN type = 'consume' THEN -cents ELSE cents END) AS c FROM row WHERE kind = 'entry'",
        )
        .get()
      expect(Number(summed?.c)).toBe(8_500)
      disk.close()

      // 冷启动后首页汇总也必须还是 85 元，而不是从空账本重算成 0。
      const reopened = new PluginHost(appHostOptions())
      hosts.push(reopened)
      await reopened.activate('ledger')
      const home = await call(reopened, 'home')
      const summary = Object.fromEntries(
        (home.summary as Array<{ label: string; value: string }>).map((item) => [item.label, item.value]),
      )
      expect(summary['储值余额']).toBe('¥85.00')
      expect(summary['卡数']).toBe('1')
      // 首页的下拉选项由插件给出（手机端不硬编码业务），余额就在这里对账。
      expect(home.options.cardId[0]).toEqual({ value: cardId, label: '陈女士（¥85.00）' })
    },
  )
})

describe('ledger plugin: 改名与历史数据', () => {
  it(
    '同一张卡改名是覆盖，不会再出现两条',
    { timeout: 60_000 },
    async () => {
      const workspace = await tempWorkspace()
      const host = await startedHost(workspace)
      const cardId = await openCard(host, {
        name: '张三',
        cardType: 'value',
        initialCents: 10_000,
        requestId: 'rename-open',
      })

      const renamed = await call(host, 'card', { id: cardId, name: '张三（改名）', cardType: 'value' })
      expect(renamed.status).toBe(200)

      const cards = await call(host, 'cards')
      const same = (cards.cards as Array<Record<string, any>>).filter((item) => item.id === cardId)
      // 旧 JSONL 实现这里会是 2 条同 id 记录（张三 / 张三（改名））。
      expect(same).toHaveLength(1)
      expect(same[0]!.name).toBe('张三（改名）')
      // 改名不该动钱：名字是卡的一个属性，不是一笔新流水。
      expect(same[0]!.cents).toBe(10_000)
    },
  )

  it(
    '旧 ledger.jsonl 首次启动搬进 app.db：重复卡折叠成一条，原文件改名留档',
    { timeout: 60_000 },
    async () => {
      const workspace = await tempWorkspace()
      await installBuiltinPlugin(workspace, 'ledger', { roots: [bundleRoot], kind: 'app' })
      const stateDir = join(workspace, '.pilot', 'plugins', '.state', 'ledger')
      await mkdir(stateDir, { recursive: true })

      const at = '2026-01-01T09:00:00.000Z'
      const legacy = [
        { kind: 'card', id: 'card_legacy', name: '张三', cardType: 'value', customer: '139', createdAt: at },
        { kind: 'entry', id: 'legacy_open', type: 'open', at, cardId: 'card_legacy', cents: 10_000 },
        // 旧实现改名后又追加了一整行，同一个 id 出现两次——正是要折叠的脏数据。
        { kind: 'card', id: 'card_legacy', name: '张三（改名）', cardType: 'value', customer: '139', createdAt: at },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n')
      await writeFile(join(stateDir, 'ledger.jsonl'), `${legacy}\n`, 'utf8')

      const host = new PluginHost(appHostOptions())
      hosts.push(host)
      await host.setGrant('ledger', {
        enabled: true,
        permissions: ['ledger:read', 'ledger:write', 'host:notify'],
      })
      await host.activate('ledger')

      const cards = await call(host, 'cards')
      expect(cards.cards as Array<Record<string, any>>).toHaveLength(1)
      expect((cards.cards as Array<Record<string, any>>)[0]!.name).toBe('张三（改名）')
      // 余额仍由流水算出来：搬迁不能把钱搬丢。
      expect((cards.cards as Array<Record<string, any>>)[0]!.cents).toBe(10_000)

      // 原文件改名留档，不会在每次启动重复导入。
      await expect(stat(join(stateDir, 'ledger.jsonl'))).rejects.toThrow()
      expect((await stat(join(stateDir, 'ledger.jsonl.migrated'))).size).toBeGreaterThan(0)
    },
  )

  it(
    '明细超过旧上限（20 万行）仍能按页读到最新一笔',
    { timeout: 180_000 },
    async () => {
      const workspace = await tempWorkspace()
      const host = await startedHost(workspace)
      const cardId = await openCard(host, { name: '批发客户', cardType: 'value', requestId: 'bulk-open' })
      const stateDir = join(workspace, '.pilot', 'plugins', '.state', 'ledger')
      const file = join(stateDir, 'app.db')
      await host.stopAll()

      // 直接往库里灌数：走 20 万次 RPC 只会让这个测试变成测协议，而不是测上限。
      const bulk = 200_000
      const disk = new DatabaseSync(file)
      disk.exec('PRAGMA journal_mode = WAL')
      const insert = disk.prepare(
        `INSERT INTO row (kind, id, at, card_id, type, cents, times, data)
         VALUES ('entry', ?, ?, ?, 'consume', ?, 0, ?)`,
      )
      disk.exec('BEGIN')
      for (let i = 0; i < bulk; i += 1) {
        const row = {
          kind: 'entry',
          id: `bulk_${i}`,
          at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
          cardId,
          type: 'consume',
          cents: 100,
          note: `bulk-${i}`,
        }
        insert.run(row.id, row.at, cardId, 100, JSON.stringify(row))
      }
      disk.exec('COMMIT')
      disk.close()

      const reopened = new PluginHost(appHostOptions())
      hosts.push(reopened)
      await reopened.activate('ledger')

      const first = await call(reopened, 'ledger', { limit: 3, offset: 0 })
      expect(first.status).toBe(200)
      // 开卡没带期初金额，所以流水就是灌进去的 20 万条。
      // 旧实现在这里只能读到 MAX_ROWS_READ（200_000）为止，看似相等，
      // 真正会丢的是下面那条尾部断言：超出上限的旧账直接读不出来。
      expect(first.total).toBe(bulk)
      expect((first.entries as Array<Record<string, any>>)[0]!.sub).toContain(`bulk-${bulk - 1}`)

      // 尾部（最旧那笔）同样能翻到，说明分页没有在中间截断。
      const tail = await call(reopened, 'ledger', { limit: 3, offset: bulk - 1 })
      expect((tail.entries as Array<Record<string, any>>).map((item) => item.sub)).toEqual(
        expect.arrayContaining([expect.stringContaining('bulk-0')]),
      )
    },
  )
})

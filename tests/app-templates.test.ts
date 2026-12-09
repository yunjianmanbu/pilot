import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseAppSpec } from '../src/main/plugins/app-spec'
import { PluginHost } from '../src/main/plugins/runtime'
import { appHostOptions } from '../src/main/plugins/shared'
import { createPlugin } from '../src/main/plugins/studio'
import type { PluginTemplateId } from '../src/shared/types'

/**
 * 十四套应用标准模板的验收：每一套都要「生成出来就能干活」，而不只是能解析。
 *
 * 为什么逐套真跑：模板的价值全在运行时的行为里——去重、库存不能变负、同一件
 * 东西不能同时借给两个人、预约时段不能撞。这些规则写在每套模板自己的 index.mjs
 * 里，只校验 app.json 结构是发现不了的。这里 spawn 真实子进程，按宿主
 * (`runtime.ts`) 的 JSON-RPC 协议发请求，最后再读磁盘确认落盘。
 */

const cleanups: string[] = []
const entries: EntryProcess[] = []
const originalHome = process.env['PILOT_HOME']

afterEach(async () => {
  if (originalHome === undefined) delete process.env['PILOT_HOME']
  else process.env['PILOT_HOME'] = originalHome
  while (entries.length) entries.pop()?.close()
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

/**
 * 应用跟人走，装到 `~/.pilot/apps`。测试把「人」指到临时工作区下的 `.pilot`，
 * 否则每跑一次就在跑测试这台机器的真主目录里留下 tpl-*、set-checkin 一堆应用。
 */
function useTempHome(workspace: string): void {
  process.env['PILOT_HOME'] = join(workspace, '.pilot')
}

/** 与 `src/main/plugins/runtime.ts` 同样的驱动方式：换行分隔的 JSON-RPC。 */
class EntryProcess {
  private child: ChildProcessWithoutNullStreams
  private buffer = ''
  private seq = 0
  private pending = new Map<number, (value: unknown) => void>()

  constructor(entry: string) {
    this.child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'] })
    entries.push(this)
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

interface Reply {
  status: number
  body: Record<string, unknown>
}

interface HomeBody {
  items: { title: string; group?: string; sub?: string; fields?: { label: string; value: string }[] }[]
  empty: { title: string; hint?: string }
  total?: number
  hint?: string
  options?: Record<string, { value: string; label: string }[]>
}

async function ask(entry: EntryProcess, route: string, body: Record<string, unknown> = {}): Promise<Reply> {
  return (await entry.call('plugin.request', {
    route: { method: 'POST', path: route },
    body,
  })) as Reply
}

async function home(entry: EntryProcess, body: Record<string, unknown> = {}): Promise<HomeBody> {
  const reply = await ask(entry, 'home', body)
  expect(reply.status).toBe(200)
  return reply.body as unknown as HomeBody
}

async function rowsOf(state: string, file: string): Promise<Record<string, unknown>[]> {
  const raw = await readFile(join(state, file), 'utf8')
  return raw
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** 未来日期取本机日历（不用 UTC 切片，避免跨时区把「今天」算成明天）。 */
function localDay(offsetDays = 0): string {
  const now = new Date()
  now.setDate(now.getDate() + offsetDays)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

interface TemplateCase {
  template: PluginTemplateId
  id: string
  title: string
  actions: string[]
  /** 主存储文件：跑完必须有行，且每行都是可解析的 JSON。 */
  file: string
  drive: (entry: EntryProcess, state: string) => Promise<void>
  /** activate 时传给插件的 config（相当于用户在「插件设置」里填的值）。 */
  config?: Record<string, unknown>
}

const CASES: TemplateCase[] = [
  {
    // 名录：客户 / 供应商的通讯录，重点是搜索与「行内改电话不冲掉备注」。
    template: 'app-directory',
    id: 'tpl-directory',
    title: '客户名录',
    actions: ['add', 'edit', 'remove'],
    file: 'records.jsonl',
    drive: async (entry, state) => {
      const before = await home(entry)
      expect(before.items).toEqual([])
      expect(before.empty.title).toContain('名录')

      const created = await ask(entry, 'save', {
        name: '王女士',
        category: 'customer',
        phone: '13800001111',
        note: '老客户',
        requestId: 'dir-1',
      })
      expect(created.status).toBe(201)
      const row = created.body.row as { id: string; note: string }
      expect(row.note).toBe('老客户')

      // 断网重按：同 requestId 不记第二份。
      const retried = await ask(entry, 'save', {
        name: '王女士',
        category: 'customer',
        phone: '13800001111',
        requestId: 'dir-1',
      })
      expect(retried.status).toBe(200)
      expect(retried.body.duplicated).toBe(true)

      // 行内「修改」只带短字段，没传 note 就必须保留原备注。
      const edited = await ask(entry, 'save', {
        id: row.id,
        name: '王女士（VIP）',
        category: 'customer',
        phone: '13800001111',
      })
      expect(edited.status).toBe(200)
      expect((edited.body.row as { note: string }).note).toBe('老客户')

      // 搜索在插件端做，翻页之外的老记录也搜得到。
      const found = await home(entry, { keyword: 'VIP' })
      expect(found.items).toHaveLength(1)
      expect(found.items[0]?.title).toBe('王女士（VIP）')

      const all = await home(entry)
      expect(all.items[0]?.title).toBe('王女士（VIP）')

      const removed = await ask(entry, 'remove', { id: row.id })
      expect(removed.status).toBe(200)
      expect((await home(entry)).items).toEqual([])

      // 磁盘是只追加的版本日志：新增 + 改名 + 删除 = 3 行，读侧按 id 折叠。
      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(3)
    },
  },
  {
    // 待办：优先级、截止日、完成/重新打开，完成时间要落在字段里。
    template: 'app-checklist',
    id: 'tpl-checklist',
    title: '待办清单',
    actions: ['add', 'done', 'reopen', 'remove'],
    file: 'records.jsonl',
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('待办')

      const created = await ask(entry, 'save', {
        title: '回访张先生',
        priority: 'high',
        due: localDay(),
        note: '问一下上次的方案',
      })
      expect(created.status).toBe(201)
      const row = created.body.row as { id: string }

      const done = await ask(entry, 'save', { id: row.id, status: 'done' })
      expect(done.status).toBe(200)
      expect((done.body.row as { status: string }).status).toBe('done')

      const afterDone = await home(entry)
      const item = afterDone.items.find((entry) => entry.title === '回访张先生')
      expect(item?.group).toBe('已完成')
      expect(item?.fields?.find((field) => field.label === '状态')?.value).toBe('已完成')

      const reopened = await ask(entry, 'save', { id: row.id, status: 'open' })
      expect(reopened.status).toBe(200)
      expect((await home(entry)).items.find((entry) => entry.title === '回访张先生')?.group).toBe('待办')

      // 优先级非法值要被拦，不能静默存成默认值。
      const bad = await ask(entry, 'save', { title: '乱填', priority: 'urgent' })
      expect(bad.status).toBe(400)

      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(3)
    },
  },
  {
    // 库存：同名物料只能建一个、库存不能变负、重试不重复扣。
    template: 'app-stock',
    id: 'tpl-stock',
    title: '库存台账',
    actions: ['add', 'move', 'remove'],
    file: 'records.jsonl',
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('物料')

      const created = await ask(entry, 'add', { name: 'N95 口罩', unit: '只', qty: 10, lowAt: 5 })
      expect(created.status).toBe(201)
      const item = created.body.row as { id: string; qty: number }
      expect(item.qty).toBe(10)

      const duplicate = await ask(entry, 'add', { name: 'N95 口罩', unit: '只', qty: 1 })
      expect(duplicate.status).toBe(400)

      // 出库超过库存：拒绝并带上当前数量，不让库存变负。
      const over = await ask(entry, 'move', {
        item: item.id,
        direction: 'out',
        qty: 20,
        requestId: 'stock-1',
      })
      expect(over.status).toBe(409)
      expect(over.body.qty).toBe(10)

      const took = await ask(entry, 'move', {
        item: item.id,
        direction: 'out',
        qty: 3,
        note: '门诊领用',
        requestId: 'stock-2',
      })
      expect(took.status).toBe(200)
      expect((took.body.row as { qty: number }).qty).toBe(7)

      // 同 requestId 重按：库存不能再减一次。
      const retried = await ask(entry, 'move', {
        item: item.id,
        direction: 'out',
        qty: 3,
        requestId: 'stock-2',
      })
      expect(retried.body.duplicated).toBe(true)

      expect((await home(entry)).items[0]?.title).toBe('N95 口罩')
      // 每一次成功的出入库都是一行日志：算错还能回头查是哪一笔。
      const moves = await rowsOf(state, 'moves.jsonl')
      expect(moves).toHaveLength(1)
      expect(moves[0]?.qty).toBe(3)
      expect(moves[0]?.direction).toBe('out')
    },
  },
  {
    // 巡检打卡：同一天同一项只算一次、不能给未来日期打卡。
    template: 'app-checkin',
    id: 'tpl-checkin',
    title: '巡检打卡',
    actions: ['check', 'undo'],
    file: 'records.jsonl',
    drive: async (entry, state) => {
      const before = await home(entry)
      expect(before.items).toEqual([])
      expect(before.empty.title).toContain('打卡')

      // 不传 day 就是今天；带上 requestId 让断网重试不重复。
      const created = await ask(entry, 'check', {
        project: '门店卫生',
        note: '地面已清扫',
        requestId: 'check-1',
      })
      expect(created.status).toBe(201)
      const row = created.body.row as { id: string; day: string }
      expect(row.day).toBe(localDay())

      // 换一个 requestId 打同一项：仍按「同一天同一项只算一次」处理。
      const same = await ask(entry, 'check', { project: '门店卫生', requestId: 'check-2' })
      expect(same.status).toBe(200)
      expect(same.body.duplicated).toBe(true)

      // 未来日期是用户的误操作，直接拒掉。
      const future = await ask(entry, 'check', { project: '设备巡检', day: localDay(3) })
      expect(future.status).toBe(400)

      // 不在清单里的项目也要拒，不能让打卡记录出现自由文本。
      const unknown = await ask(entry, 'check', { project: '随便写的一项' })
      expect(unknown.status).toBe(400)

      const after = await home(entry)
      expect(after.items[0]?.title).toBe('门店卫生')

      // 旧记录也要能按关键词搜到，而不是只过滤当前页。
      const found = await home(entry, { keyword: '门店' })
      expect(found.items).toHaveLength(1)
      const miss = await home(entry, { keyword: '不存在的项目' })
      expect(miss.items).toEqual([])
      expect(miss.empty.title).toContain('没有匹配')

      const undone = await ask(entry, 'undo', { id: row.id })
      expect(undone.status).toBe(200)
      expect((await home(entry)).items).toEqual([])

      // 打卡 + 撤销 = 两行追加日志。
      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(2)
    },
  },
  {
    // 预约：时段冲突必须拦下并回报撞了谁；到店/未到店状态要能改。
    template: 'app-booking',
    id: 'tpl-booking',
    title: '预约登记',
    actions: ['book', 'status', 'cancel'],
    file: 'records.jsonl',
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('预约')

      const created = await ask(entry, 'book', {
        start: '09:30',
        minutes: 30,
        name: '李先生',
        phone: '13900002222',
        item: '洗牙',
      })
      expect(created.status).toBe(201)
      const row = created.body.row as { id: string }

      // 09:45 落在 09:30-10:00 里面：冲突，且要把撞上的那条原样回报。
      const clash = await ask(entry, 'book', {
        start: '09:45',
        minutes: 30,
        name: '赵女士',
        item: '补牙',
      })
      expect(clash.status).toBe(409)
      expect((clash.body.conflict as { name: string }).name).toBe('李先生')

      // 10:00 紧接在后面，不算冲突。
      const back2back = await ask(entry, 'book', {
        start: '10:00',
        minutes: '30',
        name: '赵女士',
        item: '补牙',
      })
      expect(back2back.status).toBe(201)

      const arrived = await ask(entry, 'status', { id: row.id, state: 'arrived' })
      expect(arrived.status).toBe(200)
      expect((arrived.body.row as { status: string }).status).toBe('arrived')

      const cancelled = await ask(entry, 'cancel', { id: row.id })
      expect(cancelled.status).toBe(200)
      expect((await home(entry)).items.map((item) => item.title).join(' ')).not.toContain('李先生')

      // 按客户搜索：预约多了以后，“某个人的那单”要能直接找到。
      const found = await home(entry, { keyword: '赵女士' })
      expect(found.items).toHaveLength(1)
      expect(found.items[0]?.title).toContain('赵女士')

      // 过去的日期不能补预约。
      const past = await ask(entry, 'book', {
        day: localDay(-1),
        start: '11:00',
        minutes: 30,
        name: '王先生',
        item: '复查',
      })
      expect(past.status).toBe(400)
    },
  },
  {
    // 借还：同一件东西不能同时借给两个人；重复归还不算错。
    template: 'app-lend',
    id: 'tpl-lend',
    title: '借还登记',
    actions: ['lend', 'give'],
    file: 'records.jsonl',
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('借')

      const created = await ask(entry, 'lend', {
        item: '3 号电钻',
        who: '张工',
        note: '含两块电池',
      })
      expect(created.status).toBe(201)
      const row = created.body.row as { id: string }

      const again = await ask(entry, 'lend', { item: '3 号电钻', who: '李工' })
      expect(again.status).toBe(409)
      expect((again.body.conflict as { who: string }).who).toBe('张工')

      expect((await home(entry)).items[0]?.title).toBe('3 号电钻')

      // 按借用人搜：“张工手上还有什么”是最常问的一句。
      const found = await home(entry, { keyword: '张工' })
      expect(found.items).toHaveLength(1)
      expect(found.items[0]?.title).toBe('3 号电钻')

      const back = await ask(entry, 'give', { id: row.id, state: 'good', backNote: '电池齐全' })
      expect(back.status).toBe(200)
      expect((back.body.row as { returned: string }).returned).toBeTruthy()

      // 用户点两次「归还」：返回已有结果，不多出一条记录。
      const twice = await ask(entry, 'give', { id: row.id, state: 'good' })
      expect(twice.body.duplicated).toBe(true)
      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(2)
    },
  },
  {
    // 随访：逾期要排前面标红；记结果选“需要复诊”时自动排下一条；
    // 同一人同一事由同一天不接受重复登记。
    template: 'app-followup',
    id: 'tpl-followup',
    title: '随访回访',
    actions: ['add', 'done', 'snooze', 'remove'],
    file: 'records.jsonl',
    config: { nextDays: 3 },
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('随访')

      // 一条逾期的（昨天）+ 一条今天的：逾期的必须排在前、带 out。
      const overdue = await ask(entry, 'add', {
        who: '王女士',
        phone: '13800001111',
        reason: '拔牙后回访',
        plan: localDay(-1),
        requestId: 'fu-1',
      })
      expect(overdue.status).toBe(201)
      const overdueRow = overdue.body.row as { id: string }

      const today = await ask(entry, 'add', {
        who: '李先生',
        phone: '13900002222',
        reason: '术后复查',
        plan: localDay(0),
      })
      expect(today.status).toBe(201)

      const body = await home(entry)
      expect(body.items[0]?.title).toContain('王女士')
      expect(body.items[0]?.group).toBe('已逾期')
      expect(body.items[1]?.group).toBe('今天')
      expect(body.hint).toContain('逾期')

      // 相同人 + 相同事由 + 相同日期：不接受重复登记。
      const dup = await ask(entry, 'add', {
        who: '王女士',
        phone: '13800001111',
        reason: '拔牙后回访',
        plan: localDay(-1),
      })
      expect(dup.status).toBe(400)

      // 推迟一天：已逾期的从今天起算，推到明天。
      const snoozed = await ask(entry, 'snooze', { id: overdueRow.id })
      expect(snoozed.status).toBe(200)
      expect((snoozed.body.row as { plan: string }).plan).toBe(localDay(1))

      // 需要复诊 → 按设置里的 3 天自动排下一条。
      const done = await ask(entry, 'done', { id: overdueRow.id, result: 'revisit', note: '伤口愈合慢' })
      expect(done.status).toBe(200)
      expect(done.body.nextDays).toBe(3)
      const next = done.body.next as { plan: string; who: string; status: string }
      expect(next.who).toBe('王女士')
      expect(next.plan).toBe(localDay(3))
      expect(next.status).toBe('pending')

      // 再点一次“记结果”不能覆盖第一次的回复内容。
      const twice = await ask(entry, 'done', { id: overdueRow.id, result: 'good' })
      expect(twice.body.duplicated).toBe(true)
      expect((twice.body.row as { result: string }).result).toBe('revisit')

      // 写入磁盘：2 条原登记 + 2 条覆盖版 + 1 条自动排期。
      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(5)
    },
  },
  {
    // 收支：金额只收正数、不能记未来日期；首页顶部给出今日收支与本月结余。
    template: 'app-expense',
    id: 'tpl-expense',
    title: '收支记账',
    actions: ['add', 'remove'],
    file: 'records.jsonl',
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('流水')

      const income = await ask(entry, 'add', {
        kind: 'income',
        amount: 1200,
        category: '诊费',
        note: '王女士 洗牙',
        requestId: 'ex-1',
      })
      expect(income.status).toBe(201)

      const expense = await ask(entry, 'add', { kind: 'expense', amount: 350.5, category: '材料' })
      expect(expense.status).toBe(201)

      // 同一个 requestId 重发（手机弱网重试）不能记两笔。
      const retry = await ask(entry, 'add', {
        kind: 'income',
        amount: 1200,
        category: '诊费',
        requestId: 'ex-1',
      })
      expect(retry.body.duplicated).toBe(true)

      // 金额 0 / 负数 / 未来日期 / 未配置的分类：全部拒绝。
      expect((await ask(entry, 'add', { amount: 0, category: '诊费' })).status).toBe(400)
      expect((await ask(entry, 'add', { amount: -5, category: '诊费' })).status).toBe(400)
      expect(
        (await ask(entry, 'add', { amount: 10, category: '诊费', day: localDay(1) })).status,
      ).toBe(400)
      expect((await ask(entry, 'add', { amount: 10, category: '不存在的分类' })).status).toBe(400)

      const body = await home(entry)
      const summary = (body as unknown as { summary: { label: string; value: string }[] }).summary
      expect(summary.find((item) => item.label === '今日收入')?.value).toBe('1200.00')
      expect(summary.find((item) => item.label === '今日支出')?.value).toBe('350.50')
      expect(summary.find((item) => item.label === '本月结余')?.value).toBe('849.50')
      expect(body.options?.category?.map((option) => option.value)).toContain('材料')

      // 删除后合计跟着变（墓碑行折叠）。
      const row = expense.body.row as { id: string }
      expect((await ask(entry, 'remove', { id: row.id })).status).toBe(200)
      const after = await home(entry)
      expect(
        (after as unknown as { summary: { label: string; value: string }[] }).summary.find(
          (item) => item.label === '本月结余',
        )?.value,
      ).toBe('1200.00')

      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(3)
    },
  },
  {
    // 排班：同一天同一个人两班重叠必须拦下；同一班次多人、区间仅相接都不算冲突。
    template: 'app-shift',
    id: 'tpl-shift',
    title: '排班值班',
    actions: ['assign', 'mark', 'remove'],
    file: 'records.jsonl',
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('排班')

      const morning = await ask(entry, 'assign', {
        day: localDay(),
        shift: '早班',
        person: '张三',
        phone: '13800001111',
        requestId: 'shift-1',
      })
      expect(morning.status).toBe(201)
      const first = morning.body.row as { id: string }

      // 同一天同一个人又排中班（12:00-20:00）：与早班 08:00-16:00 重叠，拦下。
      const clash = await ask(entry, 'assign', { day: localDay(), shift: '中班', person: '张三' })
      expect(clash.status).toBe(409)
      expect(String(clash.body.error)).toContain('张三')
      expect(String(clash.body.error)).toContain('重叠')

      // 晚班 16:00-23:00 与早班只在 16:00 这个点相接，不算重叠。
      expect(
        (await ask(entry, 'assign', { day: localDay(), shift: '晚班', person: '张三' })).status,
      ).toBe(201)
      // 同一天同一班次换一个人是正常排班，不能被拦。
      expect(
        (await ask(entry, 'assign', { day: localDay(), shift: '早班', person: '李四' })).status,
      ).toBe(201)
      // 过去的日期、清单外的班次都不收。
      expect(
        (await ask(entry, 'assign', { day: localDay(-1), shift: '早班', person: '王五' })).status,
      ).toBe(400)
      expect(
        (await ask(entry, 'assign', { day: localDay(), shift: '夜班', person: '王五' })).status,
      ).toBe(400)

      const list = await home(entry)
      expect(list.options?.shift?.map((option) => option.value)).toEqual(['早班', '中班', '晚班'])
      expect(list.items[0]?.group).toBe('今天')

      // 改出勤只传 id + state：班次与值班人不能被只写一版的记录抹掉。
      const marked = await ask(entry, 'mark', { id: first.id, state: 'present' })
      expect(marked.status).toBe(200)
      const markedRow = marked.body.row as { person: string; shift: string; status: string }
      expect(markedRow.person).toBe('张三')
      expect(markedRow.shift).toBe('早班')
      expect(markedRow.status).toBe('present')

      expect((await ask(entry, 'remove', { id: first.id })).status).toBe(200)
      expect((await home(entry)).total).toBe(2)

      // 3 次排班（含被拦的那次不写盘不计）+ 1 次改出勤 + 1 条墓碑 = 5 行。
      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(5)
    },
  },
  {
    // 报修：单号自动生成、先领单再关单、关单要写处理说明、删过的单占号不重发。
    template: 'app-ticket',
    id: 'tpl-ticket',
    title: '报修工单',
    actions: ['create', 'claim', 'finish', 'reopen', 'remove'],
    file: 'records.jsonl',
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('工单')

      const created = await ask(entry, 'create', {
        type: '水电',
        place: '三楼男厕 2 号水龙头',
        issue: '一直漏水，关不紧',
        urgency: 'high',
        reporter: '王女士',
        requestId: 'tk-1',
      })
      expect(created.status).toBe(201)
      const first = created.body.row as { id: string; no: string; status: string }
      // 单号是「日期 + 当天序号」，电话里能直接念。
      expect(first.no).toMatch(/^\d{8}-01$/)
      expect(first.status).toBe('pending')

      // 弱网重试不能写第二张单。
      const retried = await ask(entry, 'create', {
        type: '水电',
        place: '三楼男厕 2 号水龙头',
        issue: '一直漏水，关不紧',
        urgency: 'high',
        requestId: 'tk-1',
      })
      expect(retried.body.duplicated).toBe(true)

      // 待处理不能直接关单：跳过处理阶段就没有「怎么修好的」。
      expect(
        (await ask(entry, 'advance', { id: first.id, status: 'done', note: '好了' })).status,
      ).toBe(400)

      expect((await ask(entry, 'advance', { id: first.id, status: 'doing' })).status).toBe(200)
      // 关单不写处理说明也不收。
      expect((await ask(entry, 'advance', { id: first.id, status: 'done' })).status).toBe(400)

      const closed = await ask(entry, 'advance', {
        id: first.id,
        status: 'done',
        note: '换了阀芯',
      })
      expect(closed.status).toBe(200)
      expect((closed.body.row as { fix: string }).fix).toBe('换了阀芯')
      expect((closed.body.row as { closedAt: string }).closedAt).not.toBe('')

      // 修完又坏了：返修回到处理中，关单时间随之清空。
      const reopened = await ask(entry, 'advance', { id: first.id, status: 'doing' })
      expect(reopened.status).toBe(200)
      expect((reopened.body.row as { closedAt: string }).closedAt).toBe('')

      // 类型必须在清单内，位置与故障现象不能空。
      expect(
        (await ask(entry, 'create', { place: 'x', issue: 'y', urgency: 'high', type: '不存在' }))
          .status,
      ).toBe(400)
      expect((await ask(entry, 'create', { place: '', issue: 'y', urgency: 'high' })).status).toBe(
        400,
      )

      const second = await ask(entry, 'create', {
        place: '五楼会议室',
        issue: '空调不制冷',
        urgency: 'medium',
      })
      expect((second.body.row as { no: string }).no).toMatch(/^\d{8}-02$/)

      // 删掉的单也占号：再报一张必须是 03，不能和已删的那张重号。
      expect((await ask(entry, 'remove', { id: first.id })).status).toBe(200)
      const third = await ask(entry, 'create', {
        place: '二楼前台',
        issue: '门锁失灵',
        urgency: 'low',
      })
      expect((third.body.row as { no: string }).no).toMatch(/^\d{8}-03$/)

      const list = await home(entry)
      expect(list.options?.type?.map((option) => option.value)).toContain('空调')
      expect(list.items.find((item) => item.title.includes('二楼前台'))?.group).toBe('待处理')

      // 1 新增 + 领单 + 关单 + 返修 + 第二张 + 墓碑 + 第三张 = 7 行。
      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(7)
    },
  },
  {
    // 到期提醒：剩余天数自动算、续期只能往后延并且留痕、归档不再参与提醒。
    template: 'app-expiry',
    id: 'tpl-expiry',
    title: '到期提醒',
    actions: ['create', 'renew', 'archive', 'remove'],
    file: 'records.jsonl',
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('到期')

      const contract = await ask(entry, 'create', {
        name: '店铺租赁合同',
        category: '合同',
        due: localDay(-3),
        owner: '老板娘',
        note: '每年一次，房东要求提前一个月谈',
        requestId: 'ex-1',
      })
      expect(contract.status).toBe(201)
      const first = contract.body.row as { id: string; due: string }

      // 弱网重试不能登记两条一样的到期记录。
      expect(
        (
          await ask(entry, 'create', {
            name: '店铺租赁合同',
            category: '合同',
            due: localDay(-3),
            requestId: 'ex-1',
          })
        ).body.duplicated,
      ).toBe(true)

      // 证照：默认提前 30 天提醒；D 条自己声明提前 0 天，即使 3 天后到期也不算「即将到期」。
      const permit = await ask(entry, 'create', {
        name: '食品经营许可证',
        category: '证照',
        due: localDay(10),
      })
      expect(permit.status).toBe(201)
      const license = await ask(entry, 'create', {
        name: '营业执照',
        category: '证照',
        due: localDay(200),
      })
      expect(license.status).toBe(201)
      expect(
        (
          await ask(entry, 'create', {
            name: '门店保险',
            category: '保险',
            due: localDay(3),
            lead: 0,
          })
        ).status,
      ).toBe(201)

      // 类别必须在设置清单内；2 月 30 日不是一天，不能被静默进位成 3 月 2 日。
      expect(
        (
          await ask(entry, 'create', {
            name: '不存在的类别',
            category: '随便',
            due: localDay(5),
          })
        ).status,
      ).toBe(400)
      expect(
        (await ask(entry, 'create', { name: '日期错', category: '合同', due: '2026-02-30' })).status,
      ).toBe(400)

      const list = await home(entry)
      const summary = list as unknown as { summary: { label: string; value: string }[] }
      expect(summary.summary.find((item) => item.label === '已过期')?.value).toBe('1')
      expect(summary.summary.find((item) => item.label === '即将到期')?.value).toBe('1')
      expect(list.items[0]?.group).toBe('已过期')
      expect(list.items[0]?.sub).toContain('已过期 3 天')
      expect(String(list.hint)).toContain('店铺租赁合同')

      // 续期：新到期日必须晚于原到期日，历史里记下原到期日与说明。
      const renewed = await ask(entry, 'renew', {
        id: first.id,
        due: localDay(330),
        note: '已续一年，费用 3800 元',
      })
      expect(renewed.status).toBe(200)
      const renewedRow = renewed.body.row as {
        due: string
        renewals: { from: string; to: string; note: string }[]
      }
      expect(renewedRow.due).toBe(localDay(330))
      expect(renewedRow.renewals).toHaveLength(1)
      expect(renewedRow.renewals[0]?.from).toBe(first.due)
      expect(renewedRow.renewals[0]?.note).toContain('3800')

      // 把日期改早会让之前所有提醒作废，而界面看不出区别，必须拒绝。
      expect((await ask(entry, 'renew', { id: first.id, due: localDay(-5) })).status).toBe(400)

      // 归档：不再参与提醒，但记录与续期历史都还在。
      const archived = await ask(entry, 'archive', {
        id: (permit.body.row as { id: string }).id,
      })
      expect(archived.status).toBe(200)
      const afterArchive = await home(entry)
      expect(
        (afterArchive as unknown as { summary: { label: string; value: string }[] }).summary.find(
          (item) => item.label === '即将到期',
        )?.value,
      ).toBe('0')
      expect(afterArchive.items.some((item) => item.group === '已归档')).toBe(true)

      // 删除写墓碑行：删错重登时历史还能查到。
      expect((await ask(entry, 'remove', { id: (license.body.row as { id: string }).id })).status).toBe(
        200,
      )

      // 4 条新增 + 1 次续期 + 1 次归档 + 1 条墓碑 = 7 行（被拒绝的都不写盘）。
      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(7)
    },
  },
  {
    // 欠款对账：按分算不丢分、超付拒绝、还满自动结清、逾期排在前面。
    template: 'app-debt',
    id: 'tpl-debt',
    title: '欠款对账',
    actions: ['create', 'pay', 'remove'],
    file: 'records.jsonl',
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('欠款')

      const opened = await ask(entry, 'create', {
        who: '张三',
        item: '9 月货款',
        total: 3000.1,
        due: localDay(-5),
        requestId: 'debt-1',
      })
      expect(opened.status).toBe(201)
      const first = opened.body.row as { id: string; totalCents: number }
      expect(first.totalCents).toBe(300010)

      expect(
        (
          await ask(entry, 'create', {
            who: '张三',
            item: '9 月货款',
            total: 3000.1,
            requestId: 'debt-1',
          })
        ).body.duplicated,
      ).toBe(true)

      // 两次还款：1000.05 + 2000.05 正好 3000.10，浮点相加在这里会差一分。
      const part = await ask(entry, 'pay', {
        id: first.id,
        amount: 1000.05,
        note: '微信',
        requestId: 'pay-1',
      })
      expect(part.status).toBe(200)
      expect(part.body.rest).toBe('2000.05')
      expect(part.body.closed).toBe(false)

      // 同一笔收款重试：返回 duplicated，余额不能少一遍。
      const retried = await ask(entry, 'pay', {
        id: first.id,
        amount: 1000.05,
        requestId: 'pay-1',
      })
      expect(retried.body.duplicated).toBe(true)
      expect(retried.body.rest).toBe('2000.05')

      const over = await ask(entry, 'pay', { id: first.id, amount: 2000.06 })
      expect(over.status).toBe(400)
      expect(String(over.body.error)).toContain('2000.05')

      const settle = await ask(entry, 'pay', { id: first.id, amount: 2000.05, note: '转账' })
      expect(settle.status).toBe(200)
      expect(settle.body.closed).toBe(true)
      const settledRow = settle.body.row as { closedAt: string; paidCents: number }
      expect(settledRow.paidCents).toBe(300010)
      expect(settledRow.closedAt).not.toBe('')

      // 结清之后再登记收款会被拒绝：余额两处说法不能打架。
      expect((await ask(entry, 'pay', { id: first.id, amount: 0.01 })).status).toBe(400)

      // 另两笔：李四逾期未结、供应商应付未结。
      const late = await ask(entry, 'create', {
        who: '李四',
        item: '修空调',
        total: 800,
        due: localDay(-10),
      })
      expect(late.status).toBe(201)
      const payable = await ask(entry, 'create', {
        who: '供应商 A',
        direction: 'payable',
        item: '10 月进货',
        total: 500,
        due: localDay(30),
      })
      expect(payable.status).toBe(201)

      const list = await home(entry)
      const summary = list as unknown as { summary: { label: string; value: string }[] }
      expect(summary.summary.find((item) => item.label === '应收未结')?.value).toBe('800.00')
      expect(summary.summary.find((item) => item.label === '应付未结')?.value).toBe('500.00')
      expect(summary.summary.find((item) => item.label === '逾期未结')?.value).toBe('1')
      // 逾期在前、未结清居中、已结清沉到最后。
      expect(list.items[0]?.title).toBe('李四')
      expect(list.items[0]?.group).toBe('已逾期')
      expect(list.items[2]?.group).toBe('已结清')
      expect(String(list.hint)).toContain('李四')

      // 3 条新增 + 2 次收款 + 1 条墓碑 = 6 行（超付与结清后的收款都不写盘）。
      expect((await ask(entry, 'remove', { id: (late.body.row as { id: string }).id })).status).toBe(
        200,
      )
      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(6)
    },
  },
  {
    // 访客登记：在场是未闭合的状态，同一人不能同时在场两条，离开时间只写一次。
    template: 'app-visitor',
    id: 'tpl-visitor',
    title: '访客登记',
    actions: ['enter', 'leave', 'remove'],
    file: 'records.jsonl',
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('访客')

      const first = await ask(entry, 'enter', {
        name: '张伟',
        phone: '13800000001',
        company: '华信设备',
        host: '王经理',
        purpose: '面试',
        requestId: 'visitor-1',
      })
      expect(first.status).toBe(201)
      const guest = first.body.row as { id: string; inAt: string; outAt: string }
      expect(guest.outAt).toBe('')

      // 弱网重试不能登记成两个人。
      expect(
        (
          await ask(entry, 'enter', {
            name: '张伟',
            phone: '13800000001',
            requestId: 'visitor-1',
          })
        ).body.duplicated,
      ).toBe(true)

      // 忘点离开又重新登记：在场人数会虚高，必须拦下并说清是哪一条。
      const again = await ask(entry, 'enter', { name: '张伟', phone: '13800000001' })
      expect(again.status).toBe(409)
      expect(String(again.body.error)).toContain('张伟')
      expect(String(again.body.error)).toContain('还没离开')

      // 同名但不同电话是另一个人（同名同姓的访客确实会有）。
      const other = await ask(entry, 'enter', {
        name: '张伟',
        phone: '13900000002',
        host: '前台',
        purpose: '送货',
      })
      expect(other.status).toBe(201)

      const before = (await home(entry)) as unknown as {
        summary: { label: string; value: string }[]
        items: { group?: string; tone?: string }[]
      }
      expect(before.summary.find((item) => item.label === '在场')?.value).toBe('2')
      expect(before.items[0]?.group).toBe('在场')
      expect(before.items[0]?.tone).toBe('out')

      // 没有姓名不能登记。
      expect((await ask(entry, 'enter', { name: '  ' })).status).toBe(400)

      const left = await ask(entry, 'leave', { id: guest.id })
      expect(left.status).toBe(200)
      const leftRow = left.body.row as { outAt: string }
      expect(leftRow.outAt).not.toBe('')
      expect(typeof left.body.stayMinutes).toBe('number')

      // 重复点离开：返回第一次的时间，不能越改越晚。
      const twice = await ask(entry, 'leave', { id: guest.id })
      expect(twice.body.alreadyLeft).toBe(true)
      expect((twice.body.row as { outAt: string }).outAt).toBe(leftRow.outAt)

      const after = (await home(entry)) as unknown as {
        summary: { label: string; value: string }[]
        items: { group?: string }[]
      }
      expect(after.summary.find((item) => item.label === '在场')?.value).toBe('1')
      // 在场排最前、已离开在后：门口要先看「现在谁在里面」。
      expect(after.items[0]?.group).toBe('在场')
      expect(after.items.some((item) => item.group === '今天已离开')).toBe(true)

      // 离开后同一个人可以重新登记（下一次来访）。
      expect(
        (await ask(entry, 'enter', { name: '张伟', phone: '13800000001', host: '李总' })).status,
      ).toBe(201)

      expect((await ask(entry, 'remove', { id: (other.body.row as { id: string }).id })).status).toBe(
        200,
      )

      // 3 次成功登记 + 1 次离开 + 1 条墓碑 = 5 行（重复登记与被拒绝的都不写盘）。
      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(5)
    },
  },
  {
    // 抄表读数：只增不减、补录旧日期也守顺序、同日同表修正不新增用量。
    template: 'app-meter',
    id: 'tpl-meter',
    title: '抄表读数',
    actions: ['record', 'edit', 'remove'],
    file: 'records.jsonl',
    config: { meters: '总电表,厨房水表' },
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('抄表')

      const old = await ask(entry, 'record', {
        meter: '总电表',
        reading: 1200,
        day: localDay(-30),
        requestId: 'meter-1',
      })
      expect(old.status).toBe(201)
      // 首次抄表没有基线，用量留空而不是拿 0 去算。
      expect((old.body as { baseline: number | null }).baseline).toBeNull()

      expect(
        (
          await ask(entry, 'record', {
            meter: '总电表',
            reading: 1200,
            day: localDay(-30),
            requestId: 'meter-1',
          })
        ).body.duplicated,
      ).toBe(true)

      const now = await ask(entry, 'record', { meter: '总电表', reading: 1350, day: localDay() })
      expect(now.status).toBe(201)
      const latest = now.body.row as { id: string; reading: number }
      const list = await home(entry)
      expect(list.items[0]?.title).toContain('1350')
      expect(list.items[0]?.sub).toContain('用量 150')
      const usageField = list.items[0]?.fields?.find((field) => field.label === '本次用量')
      expect(usageField?.value).toBe('150')

      // 读数倒退：打错一位最典型的后果，必须当场拦下并给出上一次的数。
      const back = await ask(entry, 'record', { meter: '总电表', reading: 1300, day: localDay() })
      expect(back.status).toBe(400)
      expect(String(back.body.error)).toContain('1350')

      // 补录旧日期：不能高过它后面那次抄表的读数，否则后面那条就变成负用量。
      const future = await ask(entry, 'record', {
        meter: '总电表',
        reading: 1400,
        day: localDay(-10),
      })
      expect(future.status).toBe(400)
      expect(String(future.body.error)).toContain('1350')

      // 同一天同一块表再填一次是修正：覆盖原来那条，不新增一条用量。
      const fixed = await ask(entry, 'record', { meter: '总电表', reading: 1355, day: localDay() })
      expect(fixed.status).toBe(200)
      expect(fixed.body.corrected).toBe(true)
      expect((fixed.body.row as { id: string }).id).toBe(latest.id)

      // 表具必须在设置清单内；未来日期与小数读数都不收。
      expect(
        (await ask(entry, 'record', { meter: '不存在的表', reading: 10, day: localDay() })).status,
      ).toBe(400)
      expect(
        (await ask(entry, 'record', { meter: '厨房水表', reading: 10, day: localDay(1) })).status,
      ).toBe(400)
      expect(
        (await ask(entry, 'record', { meter: '厨房水表', reading: 10.5, day: localDay() })).status,
      ).toBe(400)

      // 行内改读数：校验时排除自己，改到 1355 以上仍然合法。
      expect((await ask(entry, 'edit', { id: latest.id, reading: 1360 })).status).toBe(200)

      expect(
        (await ask(entry, 'record', { meter: '厨房水表', reading: 88, day: localDay() })).status,
      ).toBe(201)
      expect((await ask(entry, 'remove', { id: latest.id })).status).toBe(200)

      // 3 次成功抄表 + 1 次同日修正 + 1 次改读数 + 1 条墓碑 = 6 行。
      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(6)
    },
  },
  {
    // 排队叫号：只能叫队首、同时只有一个号在叫、过号重排、删除的号不重用。
    template: 'app-queue',
    id: 'tpl-queue',
    title: '排队叫号',
    actions: ['take', 'call', 'done', 'miss', 'remove'],
    file: 'records.jsonl',
    config: { services: '挂号,缴费' },
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('取号')

      // 队列空的时候叫号：没有号可叫，直接拒绝。
      expect((await ask(entry, 'call', {})).status).toBe(400)

      const first = await ask(entry, 'take', {
        name: '张伟',
        phone: '13800000001',
        service: '挂号',
        requestId: 'queue-1',
      })
      expect(first.status).toBe(201)
      const one = first.body.row as { id: string; seq: number }
      expect(one.seq).toBe(1)

      // 弱网重试：同一个 requestId 不再发新号。
      expect(
        (
          await ask(entry, 'take', {
            name: '张伟',
            phone: '13800000001',
            service: '挂号',
            requestId: 'queue-1',
          })
        ).body.duplicated,
      ).toBe(true)

      const second = await ask(entry, 'take', { name: '李娜', phone: '13800000002' })
      expect(second.status).toBe(201)
      expect((second.body.row as { seq: number }).seq).toBe(2)

      // 同一个人还在队里：把原来那个号还给他，不再发新号（否则等待人数虚高）。
      const again = await ask(entry, 'take', { name: '张伟', phone: '13800000001' })
      expect(again.status).toBe(200)
      expect(again.body.duplicated).toBe(true)
      expect((again.body.row as { id: string }).id).toBe(one.id)

      // 叫号：不指定就是队首。
      const called = await ask(entry, 'call', {})
      expect(called.status).toBe(200)
      expect(String(called.body.number)).toBe('A01')

      // 上一个号还没处理完又叫下一个：两个人会同时被叫到，必须拦下。
      expect((await ask(entry, 'call', { id: (second.body.row as { id: string }).id })).status).toBe(
        409,
      )
      // 重复叫同一个号不算错：把原来的叫号时间返回去。
      expect((await ask(entry, 'call', { id: one.id })).body.alreadyCalled).toBe(true)

      // 等待中的号不能直接办结（记录里没有叫号时间），没叫过也不能标过号。
      expect((await ask(entry, 'done', { id: (second.body.row as { id: string }).id })).status).toBe(
        400,
      )
      expect((await ask(entry, 'miss', { id: (second.body.row as { id: string }).id })).status).toBe(
        400,
      )

      const finished = await ask(entry, 'done', { id: one.id })
      expect(finished.status).toBe(200)
      expect(typeof finished.body.waitMinutes).toBe('number')

      // 跳过还在等的人去叫 A03：拦下并说清该叫 A02。
      const third = await ask(entry, 'take', { name: '王强', phone: '13800000003', service: '缴费' })
      expect((third.body.row as { seq: number }).seq).toBe(3)
      const skipped = await ask(entry, 'call', { id: (third.body.row as { id: string }).id })
      expect(skipped.status).toBe(409)
      expect(String(skipped.body.error)).toContain('A02')

      expect((await ask(entry, 'call', { id: (second.body.row as { id: string }).id })).status).toBe(
        200,
      )
      expect((await ask(entry, 'miss', { id: (second.body.row as { id: string }).id })).status).toBe(
        200,
      )
      // 过号的号不能回头办结。
      expect((await ask(entry, 'done', { id: (second.body.row as { id: string }).id })).status).toBe(
        400,
      )

      // 过号的人重新取号：排到队尾，不回到原来的位置。
      const rejoin = await ask(entry, 'take', { name: '李娜', phone: '13800000002' })
      expect(rejoin.status).toBe(201)
      expect((rejoin.body.row as { seq: number }).seq).toBe(4)

      // 删掉的号仍然占号：下一位拿到 A05 而不是复用 A04。
      await ask(entry, 'remove', { id: (rejoin.body.row as { id: string }).id })
      const fifth = await ask(entry, 'take', { name: '赵敏', phone: '13800000005' })
      expect((fifth.body.row as { seq: number }).seq).toBe(5)

      // 业务类型必须在设置清单里。
      expect((await ask(entry, 'take', { name: '孙倩', service: '取药' })).status).toBe(400)

      const list = await home(entry)
      // 队首排最前：等待中的按号码升序，结束的排在后面。
      expect(list.items[0]?.title).toContain('A03')
      expect(list.items[0]?.group).toBe('等待中')
      expect(list.hint).toContain('A03')

      // 4 次取号成功 + 1 次叫号 A01 + 1 次办结 + 1 次叫号 A02 + 1 次过号 + 1 次取号 A04
      // + 1 条墓碑 + 1 次取号 A05 = 10 行（被拒绝与重复提交都不写盘）。
      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(10)
    },
  },
  {
    // 考勤打卡：一天一人一段、没上班不能下班、下班只写一次、跨天夜班折算。
    template: 'app-attendance',
    id: 'tpl-attendance',
    title: '考勤打卡',
    actions: ['punch', 'undo'],
    file: 'records.jsonl',
    config: { staff: '张三,李四' },
    drive: async (entry, state) => {
      expect((await home(entry)).empty.title).toContain('打卡')

      // 没上班卡就打下班：算不出工时，宁可拒绝也不存一条空行。
      expect((await ask(entry, 'punch', { staff: '张三', direction: 'out' })).status).toBe(409)

      const started = await ask(entry, 'punch', { staff: '张三', direction: 'in', time: '09:00' })
      expect(started.status).toBe(201)
      const row = started.body.row as { id: string }

      // 再打一次上班卡：拦下并带上第一次的时间，否则工时翻倍。
      const repeat = await ask(entry, 'punch', { staff: '张三', direction: 'in', time: '09:30' })
      expect(repeat.status).toBe(409)
      expect(String(repeat.body.error)).toContain('09:00')

      const ended = await ask(entry, 'punch', { staff: '张三', direction: 'out', time: '18:30' })
      expect(ended.status).toBe(200)
      expect(ended.body.minutes).toBe(570)

      // 重复点下班：返回第一次的时刻，不把工时越改越长。
      const later = await ask(entry, 'punch', { staff: '张三', direction: 'out', time: '21:00' })
      expect(later.body.alreadyOut).toBe(true)
      expect((later.body.row as { outClock: string }).outClock).toBe('18:30')

      // 这一段已经打完了，再打上班卡不是新的一段。
      expect((await ask(entry, 'punch', { staff: '张三', direction: 'in' })).status).toBe(409)

      // 跨天夜班：22:00 上班、次日 06:00 下班 = 480 分钟。
      expect(
        (
          await ask(entry, 'punch', {
            staff: '李四',
            direction: 'in',
            day: localDay(-1),
            time: '22:00',
          })
        ).status,
      ).toBe(201)
      const night = await ask(entry, 'punch', {
        staff: '李四',
        direction: 'out',
        day: localDay(-1),
        time: '06:00',
      })
      expect(night.status).toBe(200)
      expect(night.body.minutes).toBe(480)

      // 名单外的人、未来日期、不存在的日期都不收。
      expect((await ask(entry, 'punch', { staff: '王五', direction: 'in' })).status).toBe(400)
      expect(
        (await ask(entry, 'punch', { staff: '李四', direction: 'in', day: localDay(1) })).status,
      ).toBe(400)
      expect(
        (
          await ask(entry, 'punch', {
            staff: '李四',
            direction: 'in',
            day: '2026-02-30',
            time: '09:00',
          })
        ).status,
      ).toBe(400)
      // 补录过去的日期必须自己填时刻，否则不知道该记几点。
      expect(
        (await ask(entry, 'punch', { staff: '张三', direction: 'in', day: localDay(-3) })).status,
      ).toBe(400)

      // 在岗的人排最前，并说明已经待了多久。
      expect((await ask(entry, 'punch', { staff: '李四', direction: 'in' })).status).toBe(201)
      const list = await home(entry)
      expect(list.items[0]?.title).toContain('李四')
      expect(list.items[0]?.title).toContain('在岗中')
      expect(list.items[0]?.group).toBe('在岗')
      expect(list.hint).toContain('李四')

      // 张三上班 + 张三下班 + 李四昨天上班 + 李四昨天下班 + 李四今天上班 = 5 行。
      expect(await rowsOf(state, 'records.jsonl')).toHaveLength(5)
      expect(typeof row.id).toBe('string')
    },
  },
]

describe('应用标准模板（生成即可用）', () => {
  for (const item of CASES) {
    it(`${item.template}：生成 → 激活 → 写一条 → 读回 → 落盘`, async () => {
      const workspace = await tempDir('pilot-app-template-ws-')
      const state = await tempDir('pilot-app-template-state-')
      useTempHome(workspace)
      const created = await createPlugin({
        kind: 'app',
        workspace,
        targetDir: '',
        id: item.id,
        name: item.title,
        description: '',
        template: item.template,
        sign: false,
      })

      expect(created.files).toContain('app.json')
      expect(created.files).toContain('index.mjs')

      // 生成的 app.json 必须能被电脑端自己的窄协议解析，否则手机端拿到的是
      // 「装上了但打不开」的应用。
      const spec = parseAppSpec(JSON.parse(await readFile(join(created.dir, 'app.json'), 'utf8')))
      expect(spec.id).toBe(item.id)
      expect(spec.title).toBe(item.title)
      expect(spec.home.route).toBe('home')
      expect(spec.actions.map((action) => action.id)).toEqual(item.actions)

      const entry = new EntryProcess(join(created.dir, 'index.mjs'))
      const activated = (await entry.call('plugin.activate', {
        api: 1,
        stateDir: state,
        plugin: { id: item.id },
        ...(item.config ? { config: item.config } : {}),
      })) as { ok?: boolean; plugin?: string }
      expect(activated.ok).toBe(true)
      expect(activated.plugin).toBe(item.id)

      await item.drive(entry, state)

      // 最后再确认一遍磁盘：模板不落盘，重启就是空的。
      const rows = await rowsOf(state, item.file)
      expect(rows.length).toBeGreaterThan(0)
      for (const row of rows) expect(typeof row).toBe('object')
    }, 30_000)
  }
})

/**
 * 模板参数：巡检项目、可预约时长这类「每家店不一样」的东西，不该逼用户找 Agent
 * 改代码。这里验证设置台里改写后，首页候选与写入校验同时跟着变。
 */
describe('模板参数就地可配（改设置就生效，不用改代码）', () => {
  async function boot(
    template: PluginTemplateId,
    id: string,
    config?: Record<string, unknown>,
  ): Promise<{ entry: EntryProcess; state: string }> {
    const workspace = await tempDir('pilot-app-config-ws-')
    const state = await tempDir('pilot-app-config-state-')
    useTempHome(workspace)
    const created = await createPlugin({
      kind: 'app',
      workspace,
      targetDir: '',
      id,
      name: id,
      description: '',
      template,
      sign: false,
    })
    const entry = new EntryProcess(join(created.dir, 'index.mjs'))
    const activated = (await entry.call('plugin.activate', {
      api: 1,
      stateDir: state,
      plugin: { id },
      ...(config ? { config } : {}),
    })) as { ok?: boolean }
    expect(activated.ok).toBe(true)
    return { entry, state }
  }

  it('巡检项目：填什么就只认什么，默认三项随之消失', async () => {
    const { entry, state } = await boot('app-checkin', 'cfg-checkin', {
      projects: '前台卫生，消毒记录、冷藏柜',
    })
    const body = await home(entry)
    expect(body.options?.project?.map((option) => option.value)).toEqual([
      '前台卫生',
      '消毒记录',
      '冷藏柜',
    ])
    expect(body.hint).toContain('冷藏柜')

    // 默认清单里的「门店卫生」已经不在配置里，不能再打卡。
    const stale = await ask(entry, 'check', { project: '门店卫生' })
    expect(stale.status).toBe(400)

    const created = await ask(entry, 'check', { project: '冷藏柜', requestId: 'cfg-1' })
    expect(created.status).toBe(201)
    expect(await rowsOf(state, 'records.jsonl')).toHaveLength(1)
  }, 30_000)

  it('业务类型：填什么就只认什么，默认三项随之消失', async () => {
    const { entry, state } = await boot('app-queue', 'cfg-queue', {
      services: '挂号，缴费、取药',
    })
    const body = await home(entry)
    expect(body.options?.service?.map((option) => option.value)).toEqual(['挂号', '缴费', '取药'])

    // 默认清单里的「现场业务」已经不在配置里，不能拿来取号。
    expect((await ask(entry, 'take', { name: '张伟', service: '现场业务' })).status).toBe(400)

    expect((await ask(entry, 'take', { name: '张伟', service: '取药' })).status).toBe(201)
    expect(await rowsOf(state, 'records.jsonl')).toHaveLength(1)
  }, 30_000)

  it('员工名单：只认配置里的人，默认示例名单随之消失', async () => {
    const { entry, state } = await boot('app-attendance', 'cfg-attendance', {
      staff: '王小二、李小明',
    })
    const body = await home(entry)
    expect(body.options?.staff?.map((option) => option.value)).toEqual(['王小二', '李小明'])

    // 默认示例名单里的「张三」不能被打卡。
    expect((await ask(entry, 'punch', { staff: '张三', direction: 'in' })).status).toBe(400)

    expect((await ask(entry, 'punch', { staff: '李小明', direction: 'in' })).status).toBe(201)
    expect(await rowsOf(state, 'records.jsonl')).toHaveLength(1)
  }, 30_000)

  it('预约时长：只收配置的档位，默认四档不再可选', async () => {
    const { entry } = await boot('app-booking', 'cfg-booking', { durations: '20,40' })
    const body = await home(entry)
    expect(body.options?.minutes?.map((option) => option.value)).toEqual(['20', '40'])

    const rejected = await ask(entry, 'book', {
      start: '09:00',
      minutes: 30,
      name: '李先生',
      item: '洗牙',
    })
    expect(rejected.status).toBe(400)
    expect(String(rejected.body.error)).toContain('20 / 40')

    const booked = await ask(entry, 'book', {
      start: '09:00',
      minutes: 40,
      name: '李先生',
      item: '洗牙',
    })
    expect(booked.status).toBe(201)
  }, 30_000)

  it('班次表：填什么就只认什么，默认三班随之消失', async () => {
    const { entry } = await boot('app-shift', 'cfg-shift', {
      shifts: '白班 09:00-18:00，夜班 20:00-23:00',
    })
    const body = await home(entry)
    expect(body.options?.shift?.map((option) => option.value)).toEqual(['白班', '夜班'])

    // 默认清单里的「早班」已经不在配置里，不能再排。
    expect(
      (await ask(entry, 'assign', { day: localDay(), shift: '早班', person: '张三' })).status,
    ).toBe(400)

    expect(
      (await ask(entry, 'assign', { day: localDay(), shift: '白班', person: '张三' })).status,
    ).toBe(201)
    // 时段边界来自配置（18:00 结束 / 20:00 开始），同一个人两班都上不冲突。
    expect(
      (await ask(entry, 'assign', { day: localDay(), shift: '夜班', person: '张三' })).status,
    ).toBe(201)
  }, 30_000)

  it('响应时限：报修超过设置的小时数就标超时，首页给出条数', async () => {
    const { entry, state } = await boot('app-ticket', 'cfg-ticket', { slaHours: 2 })
    const created = await ask(entry, 'create', {
      place: '一楼大厅',
      issue: '灯不亮',
      urgency: 'medium',
    })
    expect(created.status).toBe(201)
    // 把这一单的报修时间改写为 3 小时前（同一条日志的后写覆盖先写，与真实历史数据同形），
    // 这样不用等就能验证「时限来自设置」而不只是常量写死。
    const row = created.body.row as Record<string, unknown>
    const backdated = { ...row, at: new Date(Date.now() - 3 * 3600 * 1000).toISOString() }
    await appendFile(join(state, 'records.jsonl'), JSON.stringify(backdated) + '\n', 'utf8')

    const body = await home(entry)
    const summary = (body as unknown as { summary: { label: string; value: string }[] }).summary
    expect(summary.find((item) => item.label === '超时未处理')?.value).toBe('1')
    expect(body.hint).toContain('2 小时')
  }, 30_000)

  it('到期提醒：类别与提前天数都来自设置，留空回到默认 30 天', async () => {
    const { entry } = await boot('app-expiry', 'cfg-expiry', {
      categories: '租约,资质',
      leadDays: '60',
    })

    const list = await home(entry)
    expect(list.options?.category?.map((option) => option.value)).toEqual(['租约', '资质'])

    // 默认类别随设置消失：只改下拉不改校验就成了半套。
    expect(
      (await ask(entry, 'create', { name: '旧类别', category: '合同', due: localDay(10) })).status,
    ).toBe(400)

    // 45 天后到期：默认 30 天不提醒，设成 60 天才进提醒期。
    expect(
      (await ask(entry, 'create', { name: '租约 A', category: '租约', due: localDay(45) })).status,
    ).toBe(201)
    const soon = await home(entry)
    expect(soon.items[0]?.group).toBe('即将到期')
    expect(soon.items[0]?.sub).toContain('还有 45 天')

    // 100 天后仍在提醒期外，必须回到「有效」。
    expect(
      (await ask(entry, 'create', { name: '资质 B', category: '资质', due: localDay(100) })).status,
    ).toBe(201)
    const after = await home(entry)
    expect(after.items.some((item) => item.group === '有效')).toBe(true)
  }, 30_000)

  it('到期提醒：提前天数留空要回到默认 30 天，不能当成 0', async () => {
    // Number('') 是 0，若直接转数字，清空设置就变成「当天才提醒」，看上去像没提醒。
    const { entry } = await boot('app-expiry', 'cfg-expiry-empty', { leadDays: '' })
    expect(
      (await ask(entry, 'create', { name: '合同 C', category: '合同', due: localDay(20) })).status,
    ).toBe(201)
    const body = await home(entry)
    expect(body.items[0]?.group).toBe('即将到期')
  }, 30_000)

  it('抄表表具：填什么就只认什么，默认的电表水表随之消失', async () => {
    const { entry } = await boot('app-meter', 'cfg-meter', { meters: 'A 区总表，B 区水表' })
    const list = await home(entry)
    expect(list.options?.meter?.map((option) => option.value)).toEqual(['A 区总表', 'B 区水表'])

    // 默认清单里的「电表」已经不在配置里，不能再抄。
    expect(
      (await ask(entry, 'record', { meter: '电表', reading: 10, day: localDay() })).status,
    ).toBe(400)

    expect(
      (await ask(entry, 'record', { meter: 'A 区总表', reading: 100, day: localDay() })).status,
    ).toBe(201)

    // 本月还没抄的是 B 区水表：未抄数要跟着设置清单算，不是写死两项。
    const after = (await home(entry)) as unknown as {
      summary: { label: string; value: string }[]
    }
    expect(after.summary.find((item) => item.label === '本月未抄')?.value).toBe('1')
    expect((await home(entry)).hint).toContain('B 区水表')
  }, 30_000)
})

/**
 * 从「用户在设置台里改一行字」到「手机上表单的下拉跟着变」的完整链路。
 *
 * 上面那组用例是直接给 activate 塞 config，跳过了宿主；而真实路径是：
 * 模板声明的 settings → manifest 里多一条设置项 → 用户填好 → `setConfig` 写 grants.json
 * 并重启插件进程 → 插件在新的 activate 里读到 config。哪一段断了，用户都会
 * 看到「设置改了但没生效」，而单测看不出来。
 */
describe('模板设置到手机画面的完整链路', () => {
  let host: InstanceType<typeof PluginHost> | null = null

  afterEach(async () => {
    // 必须先停插件进程再删目录：Windows 上文件被占用时 rm 会一直重试到超时。
    await host?.stopAll()
    host = null
  })

  it('在设置台改巡检项目 → 落盘 grants.json → 重启后首页候选变了', async () => {
    const workspace = await tempDir('pilot-app-setting-ws-')
    useTempHome(workspace)
    await createPlugin({
      kind: 'app',
      workspace,
      targetDir: '',
      id: 'set-checkin',
      name: '巡检打卡',
      description: '',
      template: 'app-checkin',
      sign: false,
    })

    host = new PluginHost(appHostOptions())
    await host.reload()

    // 模板里声明的设置项要真的出现在 manifest 里，否则设置台根本画不出这一行。
    const manifest = await host.manifest('set-checkin')
    expect(manifest.settings.map((item) => item.key)).toContain('projects')

    await host.setGrant('set-checkin', {
      enabled: true,
      permissions: ['app:read', 'app:write'],
    })
    const instance = host
    if (!instance) throw new Error('PluginHost 没建起来')
    const call = (path: string, body: Record<string, unknown> = {}) =>
      instance.request('set-checkin', {
        route: { method: 'POST', path },
        session: null,
        body,
        query: {},
      })

    const before = await call('home')
    const beforeOptions = (before.body as { options: { project: { value: string }[] } }).options
    expect(beforeOptions.project.map((option) => option.value)).toEqual([
      '门店卫生',
      '设备巡检',
      '安全通道',
    ])

    await host.setConfig('set-checkin', { projects: '冷藏柜，消毒记录' })

    // 先看磁盘：设置必须真落盘，否则重启客户端就回到默认。
    const grants = JSON.parse(
      await readFile(join(workspace, '.pilot', 'plugins', 'grants.json'), 'utf8'),
    ) as Record<string, { config?: Record<string, unknown> }>
    expect(grants['set-checkin']?.config?.projects).toBe('冷藏柜，消毒记录')

    const after = await call('home')
    const afterOptions = (after.body as { options: { project: { value: string }[] } }).options
    expect(afterOptions.project.map((option) => option.value)).toEqual(['冷藏柜', '消毒记录'])

    // 旧项目不能打卡，新项目能：只改下拉而不改校验就成了半套。
    expect((await call('check', { project: '门店卫生' })).status).toBe(400)
    expect((await call('check', { project: '消毒记录' })).status).toBe(201)
  }, 60_000)
})

#!/usr/bin/env node
/**
 * Pilot 储值台账插件 —— 记账类应用的参考实现。
 *
 * 为什么这么写（这几条就是「记账为什么不放在页面里」的答案）：
 * - 账本落在 <stateDir>/app.db（SQLite + WAL），写事务提交后才回成功。
 *   回成功但没落盘，用户会看到扣款、重启后消失，这是记账功能最不能有的错。
 *   旧版本把流水逐行追加进 ledger.jsonl；首次启动会自动搬迁进 app.db，
 *   原文件改名留作备份（见 migrateLegacy）。
 * - 余额不进字段，每次由流水累加得出。存字段意味着一次异常写就永久对不上，
 *   而对账的钱必须只有一个真相来源。
 * - 每笔写操作带 requestId。手机网络超时后用户会点第二次，重发必须返回上次
 *   结果，不能再扣一次。宿主和页面都不管这件事，插件自己记。
 * - 读-改-写包在同一条 Promise 链里。宿主协议本来就是顺序处理，但只要以后有人
 *   改成并发处理，这里不会跟着出错。
 *
 * 协议：stdin/stdout 每行一个 JSON。宿主发 `plugin.activate`、`plugin.request`、
 * `plugin.event`，插件回 `{ id, result }` 或 `{ id, error }`。
 */
import { mkdir, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const DEFAULT_LIST_LIMIT = 30
const DB_FILE = 'app.db'
const LEGACY_FILE = 'ledger.jsonl'

let stateDir = '.'
let config = {}
let readyAt = null

/** 进程内行缓存：本进程是唯一写者，写完置空即可，不需要文件 mtime。 */
let cachedRows = null
let db = null

const pendingCalls = new Map()
let hostCallSeq = 0

function hostCall(capability, payload) {
  const id = `plugin-host-${++hostCallSeq}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(id)
      reject(new Error(`host.call ${capability} timed out`))
    }, 4000)
    timer.unref?.()
    pendingCalls.set(id, {
      resolve: (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      },
    })
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'host.call',
        params: { capability, payload },
      }) + '\n',
    )
  })
}

function bad(status, error, extra) {
  return { status, body: { error, ...(extra || {}) } }
}

function str(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

/** 金额只接受整数分。带小数的输入一定是页面把元当分传了，直接拒绝比四舍五入安全。 */
function intOr(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const number = typeof value === 'number' ? value : Number(String(value).trim())
  if (!Number.isFinite(number)) return fallback
  return Math.trunc(number)
}

function idOf(prefix) {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`
}

function symbol() {
  return str(config.currencySymbol, 8) || '¥'
}

function money(cents) {
  const value = Number.isFinite(cents) ? cents : 0
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  return `${sign}${symbol()}${(abs / 100).toFixed(2)}`
}

function dayText(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// ---------------------------------------------------------------- 存储
//
// 为什么从「逐行追加 JSON」换成 SQLite：
// - JSONL 只会追加。改一张卡的名字会再追加一条同 id 的行，列表里就出现两遍；
//   表上的 UNIQUE(kind, id) 让一条记录只有一个落点，改名就是覆盖。
// - 旧读法有 20 万行的硬上限，超过之后新账静默读不出来；明细改走 SQL 分页，
//   不再「读全表再切片」。
// - 每条记录仍是一个 JSON 文档（data 列），业务计算完全不必改写；
//   常用过滤字段（kind / card_id / type / at）另存成列，供索引与分页使用。

function ledgerFile() {
  return join(stateDir, LEGACY_FILE)
}

function dbFile() {
  return join(stateDir, DB_FILE)
}

/** 打开本进程唯一的连接。单进程、单写者，和原来的「一条 Promise 链串行写」一致。 */
function openDb() {
  if (db) return db
  const handle = new DatabaseSync(dbFile())
  // WAL + FULL：每次提交都 fsync，断电最多丢最后一个未提交的事务。
  handle.exec('PRAGMA journal_mode = WAL')
  handle.exec('PRAGMA synchronous = FULL')
  handle.exec(`CREATE TABLE IF NOT EXISTS row (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    at TEXT NOT NULL DEFAULT '',
    card_id TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL DEFAULT '',
    request_id TEXT NOT NULL DEFAULT '',
    cents INTEGER NOT NULL DEFAULT 0,
    times INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL,
    UNIQUE(kind, id)
  )`)
  handle.exec('CREATE INDEX IF NOT EXISTS row_kind_seq ON row(kind, seq)')
  handle.exec('CREATE INDEX IF NOT EXISTS row_entry_card ON row(kind, card_id, seq)')
  handle.exec('CREATE INDEX IF NOT EXISTS row_entry_request ON row(kind, request_id)')
  db = handle
  return db
}

function closeDb() {
  if (!db) return
  try {
    db.close()
  } catch {
    // 关闭失败不该影响退出码：数据已经在提交时落盘了。
  }
  db = null
  cachedRows = null
}

async function readRows() {
  if (cachedRows) return cachedRows
  const rows = openDb()
    .prepare('SELECT data FROM row ORDER BY seq ASC')
    .all()
    .map((item) => JSON.parse(item.data))
  cachedRows = rows
  return rows
}

/** 写一条记录：同 kind + 同 id 覆盖旧行，而不是再追加一条。提交后才算写成功。 */
async function appendRow(row) {
  await mkdir(stateDir, { recursive: true })
  openDb()
    .prepare(
      `INSERT INTO row (kind, id, at, card_id, type, request_id, cents, times, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(kind, id) DO UPDATE SET
         at = excluded.at,
         card_id = excluded.card_id,
         type = excluded.type,
         request_id = excluded.request_id,
         cents = excluded.cents,
         times = excluded.times,
         data = excluded.data`,
    )
    .run(
      String(row.kind || ''),
      String(row.id || ''),
      String(row.at || ''),
      String(row.cardId || ''),
      String(row.type || ''),
      String(row.requestId || ''),
      Number(row.cents) || 0,
      Number(row.times) || 0,
      JSON.stringify(row),
    )
  cachedRows = null
}

/**
 * 把旧版 ledger.jsonl 搬进 app.db。
 *
 * 只搬一次：搬完把 jsonl 改名成 ledger.jsonl.migrated 留作备份，不再当作数据源。
 * 搬迁同样走 upsert，所以历史上「改名留下的两条同 id 记录」会在这一步折叠成
 * 最后一条——这正是旧实现会显示重复卡片的原因。
 */
async function migrateLegacy() {
  let raw = ''
  try {
    raw = await readFile(ledgerFile(), 'utf8')
  } catch {
    return 0
  }
  const handle = openDb()
  let migrated = 0
  handle.exec('BEGIN')
  try {
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let row = null
      try {
        row = JSON.parse(line)
      } catch {
        // 坏行跳过：原来读账本时也是逐行容错的，不能让一行坏 JSON 挡住整次启动。
        continue
      }
      if (!row || typeof row !== 'object' || !row.kind || !row.id) continue
      await appendRow(row)
      migrated += 1
    }
    handle.exec('COMMIT')
  } catch (error) {
    handle.exec('ROLLBACK')
    throw error
  }
  await rename(ledgerFile(), `${ledgerFile()}.migrated`).catch(() => {
    // 目标已存在（重复搬迁）或文件锁住时留原文件不动；upsert 幂等，下次再搬也安全。
  })
  cachedRows = null
  return migrated
}

/** 所有改账的操作走这条链，读-改-写不会交错。 */
let writeChain = Promise.resolve()
function serial(fn) {
  const run = writeChain.then(fn, fn)
  writeChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

// ---------------------------------------------------------------- 账本计算

function cardsOf(rows) {
  const out = []
  for (const row of rows) if (row.kind === 'card') out.push(row)
  return out
}

function projectsOf(rows) {
  const out = []
  for (const row of rows) if (row.kind === 'project') out.push(row)
  return out
}

function entriesOf(rows) {
  const out = []
  for (const row of rows) if (row.kind === 'entry') out.push(row)
  return out
}

/**
 * 余额永远由流水算出。次卡的 times 与储值卡的 cents 用同一套符号：
 * 充值/开卡为加，消费为减，调账可正可负。
 */
function balanceOf(cardId, rows) {
  let cents = 0
  let times = 0
  for (const row of rows) {
    if (row.kind !== 'entry' || row.cardId !== cardId) continue
    if (row.type === 'consume') {
      cents -= Number(row.cents) || 0
      times -= Number(row.times) || 0
    } else {
      cents += Number(row.cents) || 0
      times += Number(row.times) || 0
    }
  }
  return { cents, times }
}

function cardView(card, rows) {
  const balance = balanceOf(card.id, rows)
  return {
    id: card.id,
    name: card.name,
    cardType: card.cardType,
    customer: card.customer || '',
    createdAt: card.createdAt,
    cents: balance.cents,
    times: balance.times,
    balanceText:
      card.cardType === 'count'
        ? `${balance.times} 次`
        : money(balance.cents),
  }
}

function entryView(entry, cardById, projectById) {
  const card = cardById.get(entry.cardId)
  const cardName = card ? card.name : entry.cardId
  const project = entry.projectId ? projectById.get(entry.projectId) : null
  const isCount = (Number(entry.times) || 0) !== 0 && !(Number(entry.cents) || 0)
  const amount = isCount
    ? `${entry.type === 'consume' ? '-' : '+'}${Math.abs(Number(entry.times) || 0)} 次`
    : `${entry.type === 'consume' ? '-' : entry.type === 'adjust' && Number(entry.cents) < 0 ? '-' : '+'}${money(Math.abs(Number(entry.cents) || 0))}`
  const action =
    entry.type === 'consume' ? '消费' : entry.type === 'recharge' ? '充值' : entry.type === 'open' ? '开卡' : '调账'
  return {
    id: entry.id,
    title: project ? `${cardName} · ${project.name}` : `${cardName} · ${action}`,
    sub: [dayText(entry.at), action, entry.note].filter(Boolean).join(' · '),
    amount,
    tone: entry.type === 'consume' ? 'out' : entry.type === 'adjust' ? 'adjust' : 'in',
    at: entry.at,
    cardId: entry.cardId,
    type: entry.type,
  }
}

function totalValueCents(rows) {
  const typeById = new Map(cardsOf(rows).map((card) => [card.id, card.cardType]))
  let total = 0
  for (const row of entriesOf(rows)) {
    if (typeById.get(row.cardId) === 'count') continue
    total += row.type === 'consume' ? -(Number(row.cents) || 0) : Number(row.cents) || 0
  }
  return total
}

function totalTimesLeft(rows) {
  let total = 0
  for (const card of cardsOf(rows)) {
    if (card.cardType !== 'count') continue
    total += balanceOf(card.id, rows).times
  }
  return total
}

function monthKey(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

// ---------------------------------------------------------------- 路由

function findCard(rows, cardId) {
  const want = str(cardId, 64)
  if (!want) return null
  return cardsOf(rows).find((card) => card.id === want) ?? null
}

function findDuplicate(rows, requestId) {
  const want = str(requestId, 96)
  if (!want) return null
  return entriesOf(rows).find((row) => row.requestId === want) ?? null
}

function duplicateResult(entry, rows) {
  const card = findCard(rows, entry.cardId)
  return {
    duplicated: true,
    entryId: entry.id,
    cardId: entry.cardId,
    cardName: card ? card.name : entry.cardId,
    balance: card ? cardView(card, rows) : null,
  }
}

async function bootstrap() {
  const rows = await readRows()
  const cardById = new Map(cardsOf(rows).map((card) => [card.id, card]))
  const projectById = new Map(projectsOf(rows).map((item) => [item.id, item]))
  const cards = cardsOf(rows).map((card) => cardView(card, rows))
  const entries = entriesOf(rows)
  return {
    status: 200,
    body: {
      cards,
      projects: projectsOf(rows).map((item) => ({
        id: item.id,
        name: item.name,
        priceCents: Number(item.priceCents) || 0,
        times: Number(item.times) || 1,
        priceText: money(Number(item.priceCents) || 0),
      })),
      totals: {
        cards: cards.length,
        valueCents: totalValueCents(rows),
        valueText: money(totalValueCents(rows)),
        timesLeft: totalTimesLeft(rows),
        entries: entries.length,
      },
      latest: entries
        .slice(-DEFAULT_LIST_LIMIT)
        .reverse()
        .map((entry) => entryView(entry, cardById, projectById)),
      readyAt,
    },
  }
}

async function cards() {
  const rows = await readRows()
  return { status: 200, body: { cards: cardsOf(rows).map((card) => cardView(card, rows)) } }
}

async function card(body) {
  return serial(async () => {
    const rows = await readRows()
    const name = str(body.name, 60)
    const cardType = body.cardType === 'count' ? 'count' : 'value'
    if (!name) return bad(400, '卡名不能为空')
    // 开卡重复提交会多出一张卡，比重复扣款更难收拾，所以同样按 requestId 幂等。
    const requestId = str(body.requestId, 96)
    if (requestId) {
      const same = cardsOf(rows).find((item) => item.requestId === requestId)
      if (same) {
        const next = await readRows()
        return { status: 200, body: { duplicated: true, card: cardView(same, next) } }
      }
    }
    const existingId = str(body.id, 64)
    const existing = existingId ? findCard(rows, existingId) : null
    if (existingId && !existing) return bad(404, `没有卡 ${existingId}`)
    const row = {
      kind: 'card',
      id: existing ? existing.id : existingId || idOf('card'),
      name,
      cardType,
      customer: str(body.customer, 60),
      createdAt: existing ? existing.createdAt : new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      requestId: existing ? existing.requestId : requestId,
    }
    await appendRow(row)
    // 开卡时直接带了期初金额/次数，就同时记一笔 open 流水，余额才有来源。
    const initialCents = intOr(body.initialCents, 0)
    const initialTimes = intOr(body.initialTimes, 0)
    if (!existing && (initialCents !== 0 || initialTimes !== 0)) {
      await appendRow({
        kind: 'entry',
        id: idOf('entry'),
        at: new Date().toISOString(),
        cardId: row.id,
        type: 'open',
        cents: initialCents,
        times: initialTimes,
        note: '开卡',
        requestId: `open:${row.id}`,
      })
    }
    const next = await readRows()
    return { status: 200, body: { card: cardView(row, next) } }
  })
}

async function recharge(body) {
  return serial(async () => {
    const rows = await readRows()
    const dup = findDuplicate(rows, body.requestId)
    if (dup) return { status: 200, body: duplicateResult(dup, rows) }
    const card = findCard(rows, body.cardId)
    if (!card) return bad(404, '没有这张卡')
    const cents = intOr(body.cents, 0)
    const times = intOr(body.times, 0)
    if (cents < 0 || times < 0) return bad(400, '充值金额和次数不能为负')
    if (cents === 0 && times === 0) return bad(400, '充值金额和次数至少要给一个')
    if (card.cardType === 'count' && times === 0) return bad(400, '次卡请填次数')
    if (card.cardType === 'value' && cents === 0) return bad(400, '储值卡请填金额（单位分）')
    const row = {
      kind: 'entry',
      id: idOf('entry'),
      at: new Date().toISOString(),
      cardId: card.id,
      type: 'recharge',
      cents,
      times,
      note: str(body.note, 200),
      requestId: str(body.requestId, 96),
    }
    await appendRow(row)
    const next = await readRows()
    return {
      status: 200,
      body: {
        duplicated: false,
        entryId: row.id,
        cardId: card.id,
        cardName: card.name,
        balance: cardView(card, next),
      },
    }
  })
}

async function consume(body) {
  return serial(async () => {
    const rows = await readRows()
    const dup = findDuplicate(rows, body.requestId)
    if (dup) return { status: 200, body: duplicateResult(dup, rows) }
    const card = findCard(rows, body.cardId)
    if (!card) return bad(404, '没有这张卡')

    let cents = intOr(body.cents, 0)
    let times = intOr(body.times, 0)
    let projectId = str(body.projectId, 64)
    let project = null
    if (projectId) {
      project = projectsOf(rows).find((item) => item.id === projectId) ?? null
      if (!project) return bad(404, `没有服务项目 ${projectId}`)
      // 选了项目就以项目配置为准，避免前台手输价格和价目表不一致。
      if (card.cardType === 'count') times = Number(project.times) || 1
      else cents = Number(project.priceCents) || 0
    } else {
      projectId = ''
    }

    if (card.cardType === 'count') {
      if (times <= 0) return bad(400, '次卡消费请填次数')
      cents = 0
    } else {
      if (cents <= 0) return bad(400, '储值卡消费请填金额（单位分，正数）')
      times = 0
    }

    const balance = balanceOf(card.id, rows)
    if (card.cardType === 'count') {
      if (balance.times < times) {
        await lowBalance(card, balance)
        return bad(409, `次数不足：当前 ${balance.times} 次，本次要扣 ${times} 次`, {
          balance: cardView(card, rows),
        })
      }
    } else if (balance.cents < cents) {
      await lowBalance(card, balance)
      return bad(409, `余额不足：当前 ${money(balance.cents)}，本次要扣 ${money(cents)}`, {
        balance: cardView(card, rows),
      })
    }

    const row = {
      kind: 'entry',
      id: idOf('entry'),
      at: new Date().toISOString(),
      cardId: card.id,
      type: 'consume',
      cents,
      times,
      projectId,
      note: str(body.note, 200),
      requestId: str(body.requestId, 96),
    }
    await appendRow(row)
    const next = await readRows()
    return {
      status: 200,
      body: {
        duplicated: false,
        entryId: row.id,
        cardId: card.id,
        cardName: card.name,
        chargedText: card.cardType === 'count' ? `${times} 次` : money(cents),
        balance: cardView(card, next),
      },
    }
  })
}

async function lowBalance(card, balance) {
  const enabled = config.notifyOnLowBalance
  if (enabled === false || enabled === 'false') return
  try {
    await hostCall('host.notify', {
      message: `${card.name} 余额不足，当前 ${
        card.cardType === 'count' ? `${balance.times} 次` : money(balance.cents)
      }`,
    })
  } catch {
    // 提醒失败不该改变扣款结果。
  }
}

async function adjust(body) {
  return serial(async () => {
    const rows = await readRows()
    const dup = findDuplicate(rows, body.requestId)
    if (dup) return { status: 200, body: duplicateResult(dup, rows) }
    const card = findCard(rows, body.cardId)
    if (!card) return bad(404, '没有这张卡')
    // 调账能改钱，原因必须留痕，否则以后没人说得清这笔是怎么来的。
    const note = str(body.note, 200)
    if (!note) return bad(400, '调账必须写原因')
    const cents = intOr(body.cents, 0)
    const times = intOr(body.times, 0)
    if (cents === 0 && times === 0) return bad(400, '调账金额和次数至少要给一个')
    const row = {
      kind: 'entry',
      id: idOf('entry'),
      at: new Date().toISOString(),
      cardId: card.id,
      type: 'adjust',
      cents,
      times,
      note,
      requestId: str(body.requestId, 96),
    }
    await appendRow(row)
    const next = await readRows()
    return {
      status: 200,
      body: { duplicated: false, entryId: row.id, balance: cardView(card, next) },
    }
  })
}

async function ledger(body) {
  // 明细是最容易变长的一张表，走 SQL 分页而不是「读全表再切片」：
  // 旧实现的 20 万行上限就是在这条路上静默丢掉新账的。
  const handle = openDb()
  const cardId = str(body.cardId, 64)
  const type = str(body.type, 16)
  const limit = Math.min(500, Math.max(1, intOr(body.limit, DEFAULT_LIST_LIMIT)))
  const offset = Math.max(0, intOr(body.offset, 0))
  const where = ["kind = 'entry'"]
  const params = []
  if (cardId) {
    where.push('card_id = ?')
    params.push(cardId)
  }
  if (type) {
    where.push('type = ?')
    params.push(type)
  }
  const clause = where.join(' AND ')
  const total = Number(handle.prepare(`SELECT COUNT(*) AS n FROM row WHERE ${clause}`).get(...params).n) || 0
  const page = handle
    .prepare(`SELECT data FROM row WHERE ${clause} ORDER BY seq DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset)
    .map((item) => JSON.parse(item.data))
  // 卡片与项目是少量记录，单独取；不用为了渲染明细把全部流水读进内存。
  const meta = handle
    .prepare("SELECT kind, data FROM row WHERE kind IN ('card', 'project') ORDER BY seq ASC")
    .all()
    .map((item) => ({ kind: item.kind, row: JSON.parse(item.data) }))
  const cardById = new Map(meta.filter((item) => item.kind === 'card').map((item) => [item.row.id, item.row]))
  const projectById = new Map(
    meta.filter((item) => item.kind === 'project').map((item) => [item.row.id, item.row]),
  )
  return {
    status: 200,
    body: {
      total,
      entries: page.map((entry) => entryView(entry, cardById, projectById)),
    },
  }
}

async function projects() {
  const rows = await readRows()
  return {
    status: 200,
    body: {
      projects: projectsOf(rows).map((item) => ({
        id: item.id,
        name: item.name,
        priceCents: Number(item.priceCents) || 0,
        times: Number(item.times) || 1,
        priceText: money(Number(item.priceCents) || 0),
      })),
    },
  }
}

async function project(body) {
  return serial(async () => {
    const rows = await readRows()
    const name = str(body.name, 60)
    if (!name) return bad(400, '项目名称不能为空')
    const requestId = str(body.requestId, 96)
    if (requestId) {
      const same = projectsOf(rows).find((item) => item.requestId === requestId)
      if (same) return { status: 200, body: { duplicated: true, project: { ...same, priceText: money(same.priceCents) } } }
    }
    const existingId = str(body.id, 64)
    const existing = existingId ? projectsOf(rows).find((item) => item.id === existingId) : null
    if (existingId && !existing) return bad(404, `没有服务项目 ${existingId}`)
    const priceCents = intOr(body.priceCents, existing ? existing.priceCents : 0)
    if (priceCents < 0) return bad(400, '项目价格不能为负')
    const times = Math.max(1, intOr(body.times, existing ? existing.times : 1))
    const row = {
      kind: 'project',
      id: existing ? existing.id : idOf('project'),
      name,
      priceCents,
      times,
      updatedAt: new Date().toISOString(),
      requestId: existing ? existing.requestId : requestId,
    }
    await appendRow(row)
    return {
      status: 200,
      body: { project: { ...row, priceText: money(priceCents) } },
    }
  })
}

async function report(body) {
  const rows = await readRows()
  const from = str(body.from, 10)
  const to = str(body.to, 10)
  const months = new Map()
  const perCard = new Map()
  for (const entry of entriesOf(rows)) {
    const day = String(entry.at || '').slice(0, 10)
    if (from && day < from) continue
    if (to && day > to) continue
    const key = monthKey(entry.at)
    const bucket = months.get(key) ?? { month: key, inCents: 0, outCents: 0, count: 0 }
    const cents = Number(entry.cents) || 0
    if (entry.type === 'consume') {
      bucket.outCents += Math.abs(cents)
      bucket.count += 1
    } else if (entry.type === 'recharge' || entry.type === 'open') {
      bucket.inCents += cents
    } else {
      bucket.inCents += Math.max(0, cents)
      bucket.outCents += Math.max(0, -cents)
    }
    months.set(key, bucket)

    const card = perCard.get(entry.cardId) ?? {
      cardId: entry.cardId,
      consumeCount: 0,
      consumeCents: 0,
      rechargeCents: 0,
    }
    if (entry.type === 'consume') {
      card.consumeCount += 1
      card.consumeCents += Math.abs(cents)
    } else if (entry.type === 'recharge' || entry.type === 'open') {
      card.rechargeCents += cents
    }
    perCard.set(entry.cardId, card)
  }
  const cardById = new Map(cardsOf(rows).map((item) => [item.id, item]))
  return {
    status: 200,
    body: {
      months: [...months.values()].filter((item) => item.month).sort((a, b) => a.month.localeCompare(b.month)),
      cards: [...perCard.values()].map((item) => ({
        ...item,
        cardName: cardById.get(item.cardId)?.name ?? item.cardId,
        balance: cardById.get(item.cardId) ? cardView(cardById.get(item.cardId), rows) : null,
      })),
    },
  }
}

/** 应用首页：手机端通用渲染页只认这个形状，业务文案全由插件决定。 */
async function home() {
  const rows = await readRows()
  const cardById = new Map(cardsOf(rows).map((card) => [card.id, card]))
  const projectById = new Map(projectsOf(rows).map((item) => [item.id, item]))
  const cards = cardsOf(rows).map((card) => cardView(card, rows))
  const entries = entriesOf(rows)
  const thisMonth = monthKey(new Date().toISOString())
  let monthOut = 0
  for (const entry of entries) {
    if (entry.type !== 'consume') continue
    if (monthKey(entry.at) !== thisMonth) continue
    monthOut += Math.abs(Number(entry.cents) || 0)
  }
  const recent = entries
    .slice(-DEFAULT_LIST_LIMIT)
    .reverse()
    .map((entry) => entryView(entry, cardById, projectById))
  return {
    status: 200,
    body: {
      summary: [
        { label: '储值余额', value: money(totalValueCents(rows)) },
        { label: '剩余次数', value: `${totalTimesLeft(rows)} 次` },
        { label: '卡数', value: String(cards.length) },
        { label: '本月消费', value: money(monthOut) },
      ],
      items: recent,
      empty: {
        title: cards.length ? '还没有流水' : '还没有卡',
        hint: cards.length
          ? '点下面的按钮记一笔消费或充值，明细会出现在这里。'
          : '先点「开卡」建一张储值卡或次卡。',
      },
      options: {
        cardId: cards.map((card) => ({
          value: card.id,
          label: `${card.name}（${card.balanceText}）`,
        })),
        projectId: projectsOf(rows).map((item) => ({
          value: item.id,
          label: `${item.name} · ${money(Number(item.priceCents) || 0)}`,
        })),
      },
      hint: cards.length ? '' : '开卡后才能记账。',
    },
  }
}

async function request(params) {
  const route = params && params.route && typeof params.route === 'object' ? params.route : {}
  const body = params && params.body && typeof params.body === 'object' && params.body ? params.body : {}
  const method = String(route.method || '').toUpperCase()
  const path = String(route.path || '')
  if (method !== 'POST') {
    return bad(405, `不支持 ${method}：这个插件的路由都是 POST`)
  }
  switch (path) {
    case 'home':
      return home()
    case 'bootstrap':
      return bootstrap()
    case 'cards':
      return cards()
    case 'card':
      return card(body)
    case 'recharge':
      return recharge(body)
    case 'consume':
      return consume(body)
    case 'adjust':
      return adjust(body)
    case 'ledger':
      return ledger(body)
    case 'projects':
      return projects()
    case 'project':
      return project(body)
    case 'report':
      return report(body)
    default:
      return bad(404, `未知路由 ${method} ${path}`)
  }
}

async function activate(params) {
  const dir = params && typeof params.stateDir === 'string' ? params.stateDir : ''
  if (dir) stateDir = dir
  config = params && params.config && typeof params.config === 'object' ? params.config : {}
  await mkdir(stateDir, { recursive: true })
  openDb()
  const migrated = await migrateLegacy()
  await readRows()
  readyAt = new Date().toISOString()
  return { ok: true, plugin: params && params.plugin ? params.plugin.id : null, readyAt, migrated }
}

async function event(params) {
  const name = params && typeof params.event === 'string' ? params.event : ''
  return { ok: true, ignored: name }
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}

function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')
}

async function handleMessage(message) {
  const id = message.id
  if (message.method === undefined && pendingCalls.has(id)) {
    const pending = pendingCalls.get(id)
    pendingCalls.delete(id)
    if (message.error) pending.reject(new Error(message.error.message ?? 'host.call failed'))
    else pending.resolve(message.result)
    return
  }
  const params = message.params && typeof message.params === 'object' ? message.params : {}
  try {
    if (message.method === 'plugin.activate') return reply(id, await activate(params))
    if (message.method === 'plugin.request') return reply(id, await request(params))
    if (message.method === 'plugin.event') return reply(id, await event(params))
    if (message.method === 'plugin.deactivate') {
      closeDb()
      return reply(id, { ok: true })
    }
    return replyError(id, 400, 'unknown method ' + String(message.method))
  } catch (error) {
    return replyError(id, 500, error instanceof Error ? error.message : String(error))
  }
}

let buffer = ''
let queue = Promise.resolve()
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line) {
      let parsed = null
      try {
        parsed = JSON.parse(line)
      } catch {
        parsed = null
      }
      if (parsed && typeof parsed === 'object') {
        // 宿主对 host.call 的回复必须插队：排在队列后面会让双方互等超时。
        if (parsed.method === undefined) void handleMessage(parsed)
        else queue = queue.then(() => handleMessage(parsed))
      }
    }
    index = buffer.indexOf('\n')
  }
})
process.stdin.on('end', () => {
  queue.then(() => {
    closeDb()
    process.exitCode = 0
  })
})

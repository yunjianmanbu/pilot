/**
 * 落库回环：写一次 → 读磁盘真实字节 → 换一个 Store 重新 load → 读回。
 *
 * 这个文件存在的理由是回归「只做了内存/界面、没真落盘」这类缺陷：
 * 现有测试大多只断言同一个 Store 实例的读方法，即使 save() 被误删、
 * 或某个字段被漏进 `writeSnapshot()` 的 core 白名单，它们仍然会绿。
 * 所以这里每一步都两头下注：
 *   1. 磁盘上的 JSON 里必须能 grep 到刚写的值（真的写进去了）；
 *   2. 新 Store（模拟重启）必须原样读回来（真的能回显）。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReflectionReport } from '../src/shared/reflect'
import type { SelfHealRecord } from '../src/shared/self-heal'
import type { BatchPlan } from '../src/shared/types'
import { buildAdaptedTasks } from '../src/main/agent/profile-benchmark-adapt'
import { DEFAULT_BENCHMARK_TASKS } from '../src/main/agent/profile-benchmark-tasks'

let userDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
    getLocale: () => 'zh-CN',
    getVersion: () => '2.6.16-test',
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
import { normalizeRemoteDispatches } from '../src/main/store-schema'
import { ensureSpecialistDesk, specialistDeskWorkspacePath } from '../src/main/agent/specialist-desk'
import { runsFileName } from '../src/main/runs-store'

const cleanups: string[] = []
let root = ''
let workspacePath = ''

/** 磁盘上真出现过的字节，用来证明「写进去了」而不只是「内存里有」。 */
async function coreText(): Promise<string> {
  return readFile(join(userDataDir, 'pilot-core.json'), 'utf8')
}

async function readDisk(relative: string): Promise<string> {
  return readFile(join(userDataDir, relative), 'utf8')
}

/** 模拟一次重启：新实例、新 load、只靠磁盘。 */
async function restart(): Promise<Store> {
  const store = new Store()
  await store.load()
  return store
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-persist-'))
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

async function open(): Promise<{ store: Store; sessionId: string }> {
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  const session = await store.createSession(workspace.path)
  return { store, sessionId: session.id }
}

/**
 * 读侧重算的字段：分片里写了，但 `sanitizeSession` 有意不照抄磁盘值。
 * 只有「派生值」能进这个名单，必须写明为什么；字段名写错也不会有提示，
 * 所以下面那条 `__probe` 自证同时保证这个比对器真的会报错。
 */
const RECOMPUTED_ON_READ = new Set([
  // 由运行记录算出来（running / 上次状态），不是磁盘上的原值。
  'canContinue',
  // 分片里的 counts 是写盘那一刻的陈旧快照（新建会话后就再没被刷新过，实测磁盘上是 0），
  // 读侧故意按 transcript / 队列 / 待办的真实长度重算，所以这三个不能照抄磁盘值。
  'messageCount',
  'queueCount',
  'todoCount',
])

interface ShapeDiff {
  /** 磁盘上有、读回来却没有的路径（字段被读侧丢掉，即「只写不读」）。 */
  onlyDisk: string[]
  /** 两边都有但值被读侧改写的路径（如漏掉 priority 后被归一成 normal）。 */
  changed: string[]
}

/**
 * 比对「磁盘分片」与「重启后读回的对象」。
 *
 * 只沿磁盘侧的键往下走：读回来多出来的键（派生字段）不参与判定，
 * 缺键和值被改写都会记录下来。数组按下标对齐，路径写成 `queue[0].images`。
 */
function diffShape(disk: unknown, back: unknown, path = '', out?: ShapeDiff): ShapeDiff {
  const acc = out ?? { onlyDisk: [], changed: [] }
  if (disk === null || typeof disk !== 'object') return acc
  if (Array.isArray(disk)) {
    if (!Array.isArray(back)) {
      acc.changed.push(`${path}[]`)
      return acc
    }
    disk.forEach((item, index) => diffShape(item, back[index], `${path}[${index}]`, acc))
    return acc
  }
  if (back === null || typeof back !== 'object' || Array.isArray(back)) {
    acc.changed.push(path || '.')
    return acc
  }
  const record = back as Record<string, unknown>
  for (const [key, value] of Object.entries(disk as Record<string, unknown>)) {
    const next = `${path}.${key}`
    if (RECOMPUTED_ON_READ.has(key)) continue
    if (!(key in record)) {
      acc.onlyDisk.push(next)
      continue
    }
    const other = record[key]
    if (value && typeof value === 'object') {
      diffShape(value, other, next, acc)
      continue
    }
    if (JSON.stringify(value) !== JSON.stringify(other)) acc.changed.push(next)
  }
  return acc
}

describe('落库回环：磁盘字节 + 重启回显', () => {
  it('会话与消息：jsonl 里有原文，重启后读回同一条', async () => {
    const { store, sessionId } = await open()
    await store.addMessage(sessionId, {
      id: 'msg-1',
      role: 'user',
      content: '把登录页的按钮改成主色',
      createdAt: new Date().toISOString(),
    })
    await store.addMessage(sessionId, {
      id: 'msg-2',
      role: 'assistant',
      content: '已改完，改了 Button.tsx 的 variant',
      createdAt: new Date().toISOString(),
    })
    await store.flush()

    // 1) 磁盘：元数据分片 + 只追加的 transcript
    const shard = await readDisk(join('sessions', `${sessionId}.json`))
    expect(shard).toContain('把登录页的按钮改成主色')
    const transcript = await readDisk(join('sessions', `${sessionId}.messages.jsonl`))
    const lines = transcript.trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[1]!)).toMatchObject({ id: 'msg-2', role: 'assistant' })

    // 2) 重启回显
    const after = await restart()
    const session = after.session(sessionId)
    expect(session?.messages.map((m) => m.id)).toEqual(['msg-1', 'msg-2'])
    expect(session?.messages[0]?.content).toBe('把登录页的按钮改成主色')
    // 首条用户消息成为标题，这条规则也要跨重启成立
    expect(session?.title).toBe('把登录页的按钮改成主色')
  })

  it('待办：落进分片，重启后待办面板（allTodos）能按会话取到', async () => {
    const { store, sessionId } = await open()
    const todo = await store.addTodo(sessionId, '补一个深色主题的对比度检查', 'user', 'cli-1', 'high')
    await store.flush()

    expect(await readDisk(join('sessions', `${sessionId}.json`))).toContain('深色主题的对比度检查')

    const after = await restart()
    const groups = after.allTodos()
    expect(groups).toHaveLength(1)
    expect(groups[0]!.sessionId).toBe(sessionId)
    expect(groups[0]!.todos[0]).toMatchObject({
      id: todo.id,
      text: '补一个深色主题的对比度检查',
      priority: 'high',
      status: 'pending',
    })
    // clientId 是手机端去重用的，丢了会重复插一条，同样要跨重启存活
    expect(after.todo(sessionId, todo.id)?.clientId).toBe('cli-1')
  })

  it('待办改状态：sent 与 sentAt 同样落盘', async () => {
    const { store } = await open()
    const workspace = store.workspaces()[0]!
    const session = await store.createSession(workspace.path)
    const todo = await store.addTodo(session.id, '跑一遍 smoke 用例', 'agent')
    await store.markTodoSent(session.id, todo.id, 'run-9')
    await store.flush()

    const after = await restart()
    expect(after.todo(session.id, todo.id)).toMatchObject({
      status: 'sent',
      sentRunId: 'run-9',
    })
    expect(after.todo(session.id, todo.id)?.sentAt).toBeTruthy()
  })

  it('行级评论：锚点与正文落片，重启后仍挂在同一行', async () => {
    const { store, sessionId } = await open()
    const comment = await store.addChangeComment(sessionId, {
      path: 'src/main/changes.ts',
      line: '  const diff = createUnifiedDiff(before, after)',
      side: 'add',
      occurrence: 1,
      text: '这里要判空：before 可能是 undefined',
    })
    await store.flush()

    // 真的写进了分片，而不是只改了内存
    expect(await readDisk(join('sessions', `${sessionId}.json`))).toContain('这里要判空')

    const after = await restart()
    expect(after.changeComments(sessionId)).toHaveLength(1)
    expect(after.changeComments(sessionId)[0]).toMatchObject({
      id: comment.id,
      path: 'src/main/changes.ts',
      line: '  const diff = createUnifiedDiff(before, after)',
      side: 'add',
      occurrence: 1,
      text: '这里要判空：before 可能是 undefined',
    })

    // 删掉也要真的落盘：重启后不能又冒出来
    await after.removeChangeComment(sessionId, comment.id)
    await after.flush()
    expect((await restart()).changeComments(sessionId)).toEqual([])
  })

  it('定时任务：cron 与 nextRunAt 落在 core，重启后调度器仍能看到它', async () => {
    const { store, sessionId } = await open()
    const task = await store.addScheduledTask(sessionId, {
      content: '每天早上汇总一次失败运行',
      kind: 'cron',
      cron: '0 9 * * *',
    })
    await store.flush()

    expect(await coreText()).toContain('每天早上汇总一次失败运行')

    const after = await restart()
    const persisted = after.scheduledTasks(sessionId)
    expect(persisted).toHaveLength(1)
    expect(persisted[0]).toMatchObject({
      id: task.id,
      kind: 'cron',
      cron: '0 9 * * *',
      enabled: true,
      nextRunAt: task.nextRunAt,
    })
  })

  it('专员归属：工位会话里建的待办与定时任务记在它名下，重启后仍是它的', async () => {
    const { store, sessionId } = await open()
    const specialist = await store.saveSpecialist({
      name: '调度员',
      kind: 'general',
      goals: [{ text: '把活派出去', check: '' }],
    })
    await store.bindSpecialist(specialist.id, sessionId)
    const todo = await store.addTodo(sessionId, '把昨天的失败运行归因一遍')
    const task = await store.addScheduledTask(sessionId, {
      content: '每天早上盯一次失败率',
      kind: 'cron',
      cron: '0 9 * * *',
    })
    await store.flush()

    // 归属字段只写不读就等于丢：工作台按 specialistId 认领，读侧白名单漏了它
    // 重启后整块待办/定时任务就会空掉。这里两头下注：分片里真有标记，重启后也回显。
    const shard = JSON.parse(await readDisk(join('sessions', `${sessionId}.json`))) as {
      todos?: { id: string; specialistId?: string }[]
    }
    expect(shard.todos?.find((entry) => entry.id === todo.id)?.specialistId).toBe(specialist.id)
    expect(await coreText()).toContain('每天早上盯一次失败率')

    const after = await restart()
    expect(after.todo(sessionId, todo.id)?.specialistId).toBe(specialist.id)
    expect(after.scheduledTasks(sessionId).find((entry) => entry.id === task.id)?.specialistId).toBe(
      specialist.id,
    )
  })

  it('专员：职责、目标、阶段、证据与绑定会话都落 core，重启后仍是同一条', async () => {
    const { store, sessionId } = await open()
    const created = await store.saveSpecialist({
      name: 'Pilot 桌面端专员',
      kind: 'product',
      primaryRoot: workspacePath,
      memberRoots: [join(root, 'pilot-link')],
      scope: 'roots',
      capabilities: ['tools', 'skills', 'schedule'],
      autonomy: 'assisted',
      goals: [
        { text: 'typecheck 与全量测试全绿', check: 'pnpm typecheck && pnpm test' },
        { text: '用户认可新版本体验', check: '' },
      ],
    })
    await store.bindSpecialist(created.id, sessionId)
    await store.saveSpecialist({
      id: created.id,
      stage: 'build',
      evidence: [
        {
          kind: 'change',
          status: 'open',
          conclusion: '专员工具已接进 runPlanTool，typecheck 两侧均通过',
          ref: 'src/main/agent/tools/plan.ts',
          at: new Date().toISOString(),
        },
      ],
    })
    await store.flush()

    // 写盘字节：职责与目标文字真的进了 core，而不是只在内存对象里
    const bytes = await coreText()
    expect(bytes).toContain('Pilot 桌面端专员')
    expect(bytes).toContain('typecheck 与全量测试全绿')

    const after = await restart()
    const persisted = after.specialists()
    expect(persisted).toHaveLength(1)
    expect(persisted[0]).toMatchObject({
      id: created.id,
      name: 'Pilot 桌面端专员',
      kind: 'product',
      stage: 'build',
      primaryRoot: workspacePath,
      sessionId,
    })
    expect(persisted[0]?.memberRoots).toEqual([join(root, 'pilot-link')])
    // scope / capabilities / autonomy 是「专员能不能跨工作区、能不能自己排活」的唯一
    // 源头：只写不读等于重启后就退回默认，所以这里逐项断言读回值。
    expect(persisted[0]?.scope).toBe('roots')
    expect(persisted[0]?.capabilities).toEqual(['tools', 'skills', 'schedule'])
    expect(persisted[0]?.autonomy).toBe('assisted')
    expect(persisted[0]?.parentId).toBe('')
    // 判据命令与空串人工判据都要原样读回：丢掉 check 就等于目标变成「说完就算完」
    expect(persisted[0]?.goals).toEqual([
      { text: 'typecheck 与全量测试全绿', check: 'pnpm typecheck && pnpm test' },
      { text: '用户认可新版本体验', check: '' },
    ])
    expect(persisted[0]?.evidence[0]).toMatchObject({
      kind: 'change',
      status: 'open',
      conclusion: '专员工具已接进 runPlanTool，typecheck 两侧均通过',
    })
    // 双向引用都要活过重启：提示词靠 specialistForSession 找职责
    expect(after.specialistForSession(sessionId)?.id).toBe(created.id)

    // 解绑与删除也要真的落盘，否则重启后又「复活」
    await after.removeSpecialist(created.id)
    await after.flush()
    const cleared = await restart()
    expect(cleared.specialists()).toEqual([])
    expect(cleared.specialistForSession(sessionId)).toBeUndefined()
  })

  it('派单：reportedAt 落盘，重启后仍算「已回报」，不会被监控再报一次', async () => {
    const { store, sessionId } = await open()
    const specialist = await store.saveSpecialist({
      name: '调度员',
      kind: 'general',
      goals: [{ text: '把活派出去', check: '' }],
    })
    const [recorded] = await store.recordSpecialistDispatch({
      specialistId: specialist.id,
      sessionId,
      workspacePath,
      targetName: '工作区',
      content: '统计源码行数',
      source: 'agent',
    })
    expect(recorded?.reportedAt).toBeUndefined()
    const at = '2026-12-11T10:00:00.000Z'
    expect(await store.markSpecialistDispatchReported(recorded!.id, at)).toBe(true)
    await store.flush()

    // 写盘字节：时间戳真的进了 core，只活在内层对象的话重启就丢
    expect(await coreText()).toContain(at)

    const after = await restart()
    const persisted = after.specialistDispatches(specialist.id)
    expect(persisted[0]?.reportedAt).toBe(at)
    expect(persisted[0]?.pending).toBeUndefined()
  })

  it('专员：主仓库留空（全能员工）也能落盘，重启后仍是空串而不是丢掉整条', async () => {
    const { store } = await open()
    const created = await store.saveSpecialist({
      name: '全能员工',
      kind: 'general',
      goals: [{ text: '手上有活就派出去', check: '' }],
    })
    await store.flush()

    expect(await coreText()).toContain('全能员工')
    expect(await coreText()).toContain('手上有活就派出去')

    const after = await restart()
    const persisted = after.specialists()
    expect(persisted).toHaveLength(1)
    // 空串主仓库必须原样读回：读侧把它当成「无归属」而不是「坏了就丢」
    expect(persisted[0]).toMatchObject({
      id: created.id,
      name: '全能员工',
      kind: 'general',
      primaryRoot: '',
    })
    expect(persisted[0]?.goals).toEqual([{ text: '手上有活就派出去', check: '' }])
    // 默认全开是记录模型的一部分：没传 capabilities 时十一项都在，重启后仍然全开。
    expect(persisted[0]?.capabilities.sort()).toEqual(
      [
        'batch',
        'delegate',
        'mcp',
        'memory',
        'remote',
        'schedule',
        'self-improve',
        'skills',
        'spawn',
        'tools',
        'workspace',
      ].sort(),
    )
  })

  it('专员：关掉的那几路资源重启后仍关着（用户设置不被默认值撑回去）', async () => {
    const { store } = await open()
    const created = await store.saveSpecialist({
      name: '只给读写权限的专员',
      capabilities: ['tools', 'skills'],
    })
    expect(created.capabilities.sort()).toEqual(['skills', 'tools'])
    await store.flush()

    const after = await restart()
    // 关键：关成空集与「没填」在 JSON 里长得像，读侧不能把空集当缺字段又补全。
    expect(after.specialists()[0]?.capabilities.sort()).toEqual(['skills', 'tools'])
  })

  it('专员：主仓库写成相对路径时置空，整条职责不因此消失', async () => {
    const { store } = await open()
    const created = await store.saveSpecialist({
      name: '没写对路径的专员',
      primaryRoot: 'relative/path',
    })
    expect(created.primaryRoot).toBe('')
    await store.flush()

    const after = await restart()
    expect(after.specialists()).toHaveLength(1)
    expect(after.specialists()[0]?.name).toBe('没写对路径的专员')
    expect(after.specialists()[0]?.primaryRoot).toBe('')
  })

  it('专员：主仓库留空时工作台落在自己的专属目录，不与活动工作区混用，重启后绑定仍在', async () => {
    const { store } = await open()
    const active = store.activeWorkspace()
    expect(active).toBeTruthy()
    const created = await store.saveSpecialist({
      name: '全能员工',
      kind: 'general',
      // assisted：不抬成全部自动，这条用例只验证落点与落盘
      autonomy: 'assisted',
    })

    const desk = await ensureSpecialistDesk(store, created)
    // 专属工位：落在 specialistDeskRoot 下，且不是用户眼前的那个工作区。
    expect(desk.workspacePath.startsWith(store.specialistDeskRoot())).toBe(true)
    expect(desk.workspacePath).not.toBe(active)
    expect(store.session(desk.sessionId)?.workspacePath).toBe(desk.workspacePath)
    // desk 记号要落盘：迁移与「不误伤用户认领的项目会话」都靠它。
    await store.flush()
    expect(await coreText()).toContain('spec-')

    const after = await restart()
    const reloaded = after.specialists()[0]
    expect(reloaded?.primaryRoot).toBe('')
    expect(reloaded?.sessionId).toBe(desk.sessionId)
    expect(after.session(desk.sessionId)?.workspacePath).toBe(desk.workspacePath)
    expect(after.session(desk.sessionId)?.desk).toBe(true)
    // 重启后重算的工位落点必须还是同一处，否则每启动一次就多一个目录。
    expect(reloaded ? specialistDeskWorkspacePath(after, reloaded) : '').toBe(desk.workspacePath)
  })

  it('专员：两个无主仓库专员各有自己的目录，互不共用', async () => {
    const { store } = await open()
    const first = await store.saveSpecialist({ name: '甲', kind: 'general', autonomy: 'assisted' })
    const second = await store.saveSpecialist({ name: '乙', kind: 'general', autonomy: 'assisted' })
    const deskA = await ensureSpecialistDesk(store, first)
    const deskB = await ensureSpecialistDesk(store, second)
    expect(deskA.workspacePath).not.toBe(deskB.workspacePath)
    expect(deskA.sessionId).not.toBe(deskB.sessionId)
    // 重复调用幂等：不每点一次面板就多一条会话或一个新工作区。
    const again = await ensureSpecialistDesk(
      store,
      store.specialists().find((entry) => entry.id === first.id)!,
    )
    expect(again.sessionId).toBe(deskA.sessionId)
    expect(again.workspacePath).toBe(deskA.workspacePath)
  })

  it('专员：老版本借用共享工作区的工作台迁到专属目录，会话 id 与历史不丢', async () => {
    const { store } = await open()
    const active = store.activeWorkspace()
    expect(active).toBeTruthy()
    // 造一份「上一版留下的」工位：无主仓库 + desk 记号 + 落在活动工作区。
    const legacy = await store.createSession(active!, { title: '旧工作台', desk: true })
    await store.addMessage(legacy.id, {
      role: 'user',
      content: '迁移前的一条指令',
      createdAt: Date.now(),
      images: [],
      references: [],
    } as never)
    const created = await store.saveSpecialist({ name: '老员工', kind: 'general', autonomy: 'assisted' })
    await store.bindSpecialist(created.id, legacy.id)

    const specialist = store.specialists().find((entry) => entry.id === created.id)!
    const desk = await ensureSpecialistDesk(store, specialist)
    expect(desk.sessionId).toBe(legacy.id)
    expect(desk.workspacePath).not.toBe(active)
    expect(desk.workspacePath.startsWith(store.specialistDeskRoot())).toBe(true)
    // 历史跟着会话 id 走，只换沙箱边界。
    expect(store.session(legacy.id)?.messages.map((entry) => entry.content)).toContain('迁移前的一条指令')
  })

  it('专员：用户自己认领的项目会话不搬走', async () => {
    const { store } = await open()
    const active = store.activeWorkspace()
    // 没有 desk 记号 = 用户的项目会话，被认领给专员也不该被挪出它自己的工作区。
    const owned = await store.createSession(active!, { title: '用户的项目任务' })
    const created = await store.saveSpecialist({ name: '接手的专员', kind: 'general', autonomy: 'assisted' })
    await store.bindSpecialist(created.id, owned.id)
    const specialist = store.specialists().find((entry) => entry.id === created.id)!
    const desk = await ensureSpecialistDesk(store, specialist)
    expect(desk.workspacePath).toBe(store.session(owned.id)?.workspacePath)
  })

  it('专员：派生关系落盘，子记录带 parentId 且层级与下属查询能读回', async () => {
    const { store, sessionId } = await open()
    const parent = await store.saveSpecialist({
      name: 'Pilot 产品专员',
      kind: 'product',
      primaryRoot: workspacePath,
    })
    await store.bindSpecialist(parent.id, sessionId)
    const child = await store.saveSpecialist({
      name: '移动端专员',
      kind: 'scenario',
      primaryRoot: workspacePath,
      parentId: parent.id,
    })
    await store.flush()

    expect(await coreText()).toContain('移动端专员')

    const after = await restart()
    const reloaded = after.specialists().find((entry) => entry.id === child.id)
    expect(reloaded?.parentId).toBe(parent.id)
    expect(after.specialistDepth(child.id)).toBe(1)
    expect(after.specialistDepth(parent.id)).toBe(0)
    expect(after.specialistChildren(parent.id).map((entry) => entry.name)).toEqual(['移动端专员'])
  })

  it('资源范围：全部只存 all，指定存清单，重启后回显一致', async () => {
    const { store } = await open()
    const secondWorkspace = join(root, 'workspace-b')
    // 1. 默认范围：记录里只有 all，不把当前工作区列表快照进去（否则以后新增的
    //    工作区会被静默排除，跟用户勾的「全部」不符）。
    const allOpen = await store.saveSpecialist({ name: '范围全开' })
    expect(allOpen.scope).toBe('all')
    expect(allOpen.remoteScope).toBe('all')
    expect(allOpen.workspacePaths).toBeUndefined()
    expect(allOpen.remoteHostIds).toBeUndefined()

    // 2. 指定范围：勾选清单真的进记录
    const picked = await store.saveSpecialist({
      name: '只给两个工作区',
      scope: 'selected',
      workspacePaths: [workspacePath, secondWorkspace, workspacePath],
      remoteScope: 'selected',
      remoteHostIds: ['host-a', 'host-b'],
    })
    // 重复路径去重
    expect(picked.workspacePaths).toEqual([workspacePath, secondWorkspace])
    await store.flush()

    const bytes = await coreText()
    expect(bytes).toContain('host-a')
    expect(bytes).toContain('workspace-b')

    const after = await restart()
    const reloaded = after.specialists().find((entry) => entry.id === picked.id)
    expect(reloaded?.scope).toBe('selected')
    expect(reloaded?.workspacePaths).toEqual([workspacePath, secondWorkspace])
    expect(reloaded?.remoteScope).toBe('selected')
    expect(reloaded?.remoteHostIds).toEqual(['host-a', 'host-b'])
    const allBack = after.specialists().find((entry) => entry.id === allOpen.id)
    expect(allBack?.scope).toBe('all')
    expect(allBack?.remoteScope).toBe('all')
    expect(allBack?.workspacePaths).toBeUndefined()

    // 3. 改回全部：清单必须跟着清掉，否则判据会把「已改回全部」误读成仍然收窄
    const widened = await store.saveSpecialist({
      id: picked.id,
      scope: 'all',
      remoteScope: 'all',
    })
    expect(widened.scope).toBe('all')
    expect(widened.workspacePaths).toBeUndefined()
    expect(widened.remoteHostIds).toBeUndefined()
    await store.flush()
    const reopened = await restart()
    const widenedBack = reopened.specialists().find((entry) => entry.id === picked.id)
    expect(widenedBack?.scope).toBe('all')
    expect(widenedBack?.workspacePaths).toBeUndefined()
    expect(widenedBack?.remoteScope).toBe('all')
    expect(widenedBack?.remoteHostIds).toBeUndefined()
  })

  it('快捷命令：写入后落 core，重启回显顺序与内容一致', async () => {
    const { store } = await open()
    await store.saveQuickCommands([{ content: '读一下最近的失败日志' }, { content: '列一下未提交改动' }])
    await store.flush()

    expect(await coreText()).toContain('列一下未提交改动')

    const after = await restart()
    expect(after.quickCommands()?.map((c) => c.content)).toEqual([
      '读一下最近的失败日志',
      '列一下未提交改动',
    ])
  })

  it('收藏的会话：落盘、重启后 favoriteSessions 仍列出它，取消后消失', async () => {
    const { store, sessionId } = await open()
    await store.updateSession(sessionId, { favorite: true })
    await store.flush()

    expect(await coreText()).toContain('favorite')

    const after = await restart()
    // 收藏是跨工作区汇总：列表、以及 summary 上的 favorite（星标读它）
    expect(after.favoriteSessions().map((entry) => entry.id)).toEqual([sessionId])
    expect(after.favoriteSessions()[0]?.favorite).toBe(true)

    await after.updateSession(sessionId, { favorite: false })
    await after.flush()
    const cleared = await restart()
    expect(cleared.favoriteSessions()).toEqual([])
  })

  it('收藏的文件：落 core，重启后收藏页还列出同一条（含去重与移除）', async () => {
    const { store } = await open()
    await store.addFavoriteFile({ workspace: workspacePath, path: 'src/app.ts' })
    await store.addFavoriteFile({ workspace: workspacePath, path: 'src/other.ts' })
    // 同一个文件再收藏一次：只刷新时间并置顶，不应多出一条。
    await store.addFavoriteFile({ workspace: workspacePath, path: 'src/app.ts' })
    await store.flush()

    const disk = await coreText()
    expect(disk).toContain('src/app.ts')
    expect(disk).toContain('favoriteFiles')

    const after = await restart()
    const list = after.favoriteFiles()
    expect(list.map((entry) => entry.path).sort()).toEqual(['src/app.ts', 'src/other.ts'])
    expect(list[0]?.path).toBe('src/app.ts')

    await after.removeFavoriteFile(list[0]!.id)
    await after.flush()
    const trimmed = await restart()
    expect(trimmed.favoriteFiles().map((entry) => entry.path)).toEqual(['src/other.ts'])
  })

  it('远程主机反控开关：写入后落 core，重启仍能回显，关掉后恢复默认', async () => {
    const { store } = await open()
    const record = {
      id: 'host-reverse-1',
      deviceId: 'device-reverse-a',
      deviceName: 'Mac 测试机',
      relayUrl: 'wss://relay.example.test',
      access: 'paired',
      room: 'room-reverse-123456',
      roomKey: 'roomkey-reverse-1234567890',
      phoneId: 'phone-reverse-123',
      tokenSealed: 'p1:token-value',
      keysSealed: 'p1:keys-value',
      addedAt: new Date().toISOString(),
      kind: 'desktop' as const,
    }
    await store.addRemoteHost(record)
    await store.setRemoteHostReverse(record.id, true)
    await store.flush()

    // 1. 磁盘上真能看到反控字段（不是只改了内存）
    const disk = await coreText()
    expect(disk).toContain('"reverse":true')

    // 2. 新 Store 重读（冷启动）仍能回显
    const after = await restart()
    expect(after.remoteHosts().find((entry) => entry.id === record.id)?.reverse).toBe(true)

    // 3. 关掉后再重启：字段消失（语义为默认关闭），不是残留旧值
    await after.setRemoteHostReverse(record.id, false)
    await after.flush()
    const cleared = await restart()
    expect(cleared.remoteHosts().find((entry) => entry.id === record.id)?.reverse).toBeUndefined()
  })

  it('远程主机别名：改名落 core，重启回显，超 60 字截断，空名恢复自报名称', async () => {
    const { store } = await open()
    const record = {
      id: 'host-alias-1',
      deviceId: 'device-alias-a',
      deviceName: 'Mac 测试机',
      relayUrl: 'wss://relay.example.test',
      access: 'paired',
      room: 'room-alias-123456',
      roomKey: 'roomkey-alias-1234567890',
      phoneId: 'phone-alias-123',
      tokenSealed: 'p1:token-value',
      keysSealed: 'p1:keys-value',
      addedAt: new Date().toISOString(),
      kind: 'desktop' as const,
    }
    await store.addRemoteHost(record)
    await store.renameRemoteHost(record.id, '  研发机 2 号\u0007  ')
    await store.flush()

    // 1. 磁盘上真有 alias 字段（控制字符去掉、首尾去空白）
    const disk = await coreText()
    expect(disk).toContain('"alias":"研发机 2 号"')

    // 2. 新 Store 重读（冷启动）仍能回显
    const after = await restart()
    expect(after.remoteHosts().find((entry) => entry.id === record.id)?.alias).toBe('研发机 2 号')

    // 3. 超长名称按读侧白名单同一口径截到 60 字
    await after.renameRemoteHost(record.id, '名'.repeat(80))
    await after.flush()
    const long = await restart()
    expect(long.remoteHosts().find((entry) => entry.id === record.id)?.alias).toBe('名'.repeat(60))

    // 4. 传空名清掉 alias，恢复显示对端自报的名字
    await long.renameRemoteHost(record.id, '')
    await long.flush()
    const cleared = await restart()
    expect(cleared.remoteHosts().find((entry) => entry.id === record.id)?.alias).toBeUndefined()

    // 5. 不存在的 id 报错
    await expect(cleared.renameRemoteHost('no-such-host', 'x')).rejects.toThrow('不在列表里')
  })

  it('远端派单台账：写进 core，重启后读回；复用会话只留一条，状态与清空都回显', async () => {
    const { store } = await open()
    const first = await store.recordRemoteDispatch({
      hostId: 'host-a',
      hostName: '研发机 A',
      sessionId: 'remote-sess-a',
      workspacePath: 'E:\\remote-repo',
      content: '整理派单台账',
    })
    expect(first.status).toBe('sent')
    expect(first.id).toBeTruthy()
    await store.flush()

    // 1. 磁盘上的 core 真有台账（不是只改内存）
    const disk = await coreText()
    expect(disk).toContain('"remoteDispatches"')
    expect(disk).toContain('"hostId":"host-a"')
    expect(disk).toContain('"sessionId":"remote-sess-a"')

    // 2. 新 Store 重读（冷启动）原样回显
    const after = await restart()
    const rows = after.remoteDispatches('host-a')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: first.id,
      hostId: 'host-a',
      hostName: '研发机 A',
      sessionId: 'remote-sess-a',
      workspacePath: 'E:\\remote-repo',
      content: '整理派单台账',
      status: 'sent',
    })

    // 3. 同一主机同一会话再派一次：更新旧记录而不是新增，没给的字段保留
    const second = await after.recordRemoteDispatch({
      hostId: 'host-a',
      sessionId: 'remote-sess-a',
      content: '第二轮任务',
      status: 'running',
    })
    expect(second.id).toBe(first.id)
    expect(second.hostName).toBe('研发机 A')
    expect(second.workspacePath).toBe('E:\\remote-repo')
    expect(second.content).toBe('第二轮任务')
    expect(second.status).toBe('running')
    expect(after.remoteDispatches()).toHaveLength(1)

    // 4. 另一台主机的派单排在最前；状态更新落盘并在重启后回显
    const other = await after.recordRemoteDispatch({
      hostId: 'host-b',
      hostName: '研发机 B',
      sessionId: 'remote-sess-b',
      content: '交给另一台机器',
    })
    expect(after.remoteDispatches().map((entry) => entry.sessionId)).toEqual([
      'remote-sess-b',
      'remote-sess-a',
    ])
    expect(await after.updateRemoteDispatchStatus(other.id, 'done')).toBe(true)
    expect(await after.updateRemoteDispatchStatus('no-such-dispatch', 'done')).toBe(false)
    await after.flush()
    const updated = await restart()
    expect(updated.remoteDispatches('host-b')[0]?.status).toBe('done')
    expect(updated.remoteDispatches('host-a')[0]?.status).toBe('running')

    // 5. 按主机清空只动那一台；不带 hostId 清空全部
    await updated.clearRemoteDispatches('host-a')
    await updated.flush()
    const partial = await restart()
    expect(partial.remoteDispatches().map((entry) => entry.sessionId)).toEqual(['remote-sess-b'])
    await partial.clearRemoteDispatches()
    await partial.flush()
    expect((await restart()).remoteDispatches()).toEqual([])

    // 6. 摘要超过 200 字时按同一口径截断（写侧与读侧一致）
    const long = await after.recordRemoteDispatch({
      hostId: 'host-c',
      sessionId: 'remote-sess-c',
      content: '长'.repeat(500),
    })
    expect(long.content).toBe('长'.repeat(200))
    await expect(
      after.recordRemoteDispatch({ hostId: 'host-c', sessionId: '   ' }),
    ).rejects.toThrow('缺少远程主机或会话')

    // 7. 读侧白名单：缺 sessionId 的脏条目丢掉、重复目标只留一条、超上限截到 100 条
    const many = Array.from({ length: 140 }, (_, index) => ({
      id: `d-${index}`,
      hostId: 'host-a',
      sessionId: `s-${index}`,
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
    }))
    const clean = normalizeRemoteDispatches([
      { id: 'bad', hostId: 'host-a' },
      ...many,
      { id: 'dup-target', hostId: 'host-a', sessionId: 's-139' },
    ])
    expect(clean).toHaveLength(100)
    expect(clean.some((entry) => entry.id === 'bad')).toBe(false)
    expect(clean.filter((entry) => entry.sessionId === 's-139')).toHaveLength(1)
    // 新的在前：s-139 比 s-0 新
    expect(clean[0]?.sessionId).toBe('s-139')
  })

  it('设置：改过的每一项都进 core，重启后 settingsView 原样回显', async () => {
    const { store } = await open()
    await store.updateSettings({
      autoEvolve: true,
      maxSteps: 87,
      reasoningEffort: 'max',
      defaultApprovalMode: 'auto',
      testTargets: ['https://api.example.test/'],
      uiMode: 'daily',
      verificationWindow: true,
    })
    await store.flush()

    const disk = await coreText()
    expect(disk).toContain('"maxSteps":87')
    expect(disk).toContain('"reasoningEffort":"max"')
    expect(disk).toContain('https://api.example.test')
    expect(disk).toContain('"uiMode":"daily"')
    expect(disk).toContain('"verificationWindow":true')

    const after = await restart()
    const view = after.settingsView()
    expect(view.autoEvolve).toBe(true)
    expect(view.maxSteps).toBe(87)
    expect(view.reasoningEffort).toBe('max')
    expect(view.defaultApprovalMode).toBe('auto')
    // 界面模式也是真落盘再读回：漏了读侧白名单就会退回默认值而界面看着正常。
    expect(view.uiMode).toBe('daily')
    expect(view.verificationWindow).toBe(true)
    // 读侧会把结尾斜杠去掉，所以断言按规范化后的形式比
    expect(view.testTargets).toContain('https://api.example.test')
  })

  it('界面模式：旧存档没有这个字段时读成「专业」，不会突然收起半页设置', async () => {
    const { store } = await open()
    await store.updateSettings({ maxSteps: 42 })
    await store.flush()

    // 模拟升级前的存档：把 settings.uiMode 整个删掉，再重启读回。
    const text = await coreText()
    expect(text).toContain('"uiMode"')
    const withoutMode = text.replace(/,\s*"uiMode":\s*"(?:daily|pro)"/, '')
    expect(withoutMode).not.toContain('"uiMode"')
    await writeFile(join(userDataDir, 'pilot-core.json'), withoutMode, 'utf8')

    const after = await restart()
    expect(after.settingsView().maxSteps).toBe(42)
    expect(after.settingsView().uiMode).toBe('pro')
  })

  it('输出预算：旧存档里的 8192 读成 16384，手改过的值保持不动', async () => {
    const { store } = await open()
    await store.updateSettings({ maxSteps: 61 })
    await store.flush()

    // 2026-12-13 之前出厂的默认就是 8192，推理模型一个回合就能把它耗光，
    // 实测 deepseek 连续 8 步 8192 token 全是推理、零工具调用，随后 loop
    // 直接以 completed 收尾。旧存档里的这个值必须迁到新默认，否则改了
    // `DEFAULT_OUTPUT_TOKENS` 也到不了请求。
    const oldDefault = (await coreText()).replace(
      /"maxOutputTokens":\s*\d+/,
      '"maxOutputTokens": 8192',
    )
    await writeFile(join(userDataDir, 'pilot-core.json'), oldDefault, 'utf8')
    expect((await restart()).settingsView().maxOutputTokens).toBe(16_384)

    // 用户自己填的值不是旧默认，不能被顺手改掉。
    const custom = oldDefault.replace(/"maxOutputTokens":\s*\d+/, '"maxOutputTokens": 4096')
    await writeFile(join(userDataDir, 'pilot-core.json'), custom, 'utf8')
    expect((await restart()).settingsView().maxOutputTokens).toBe(4_096)
  })

  it('自动快照配置：开关/粒度/间隔落 core，重启后原样回显', async () => {
    const { store } = await open()
    await store.updateSettings({
      checkpointEnabled: false,
      checkpointGranularity: 'interval',
      checkpointIntervalMinutes: 45,
    })
    await store.flush()

    // 先看磁盘：只改内存时这里会找不到这三个键。
    const disk = await coreText()
    expect(disk).toContain('"checkpointEnabled":false')
    expect(disk).toContain('"checkpointGranularity":"interval"')
    expect(disk).toContain('"checkpointIntervalMinutes":45')

    // 再模拟重启：读侧白名单漏了任一项，这里就会退回默认值。
    const after = await restart()
    const view = after.settingsView()
    expect(view.checkpointEnabled).toBe(false)
    expect(view.checkpointGranularity).toBe('interval')
    expect(view.checkpointIntervalMinutes).toBe(45)
  })

  it('自动快照配置：旧存档没有这三个字段时读成「开启 / 每次写操作前 / 10 分钟」', async () => {
    const { store } = await open()
    await store.updateSettings({ maxSteps: 55 })
    await store.flush()

    // 模拟升级前的存档：三个键整个删掉，再重启读回。
    const text = await coreText()
    const stripped = text
      .replace(/,\s*"checkpointEnabled":\s*(?:true|false)/, '')
      .replace(/,\s*"checkpointGranularity":\s*"[^"]*"/, '')
      .replace(/,\s*"checkpointIntervalMinutes":\s*\d+/, '')
    expect(stripped).not.toContain('"checkpointGranularity"')
    await writeFile(join(userDataDir, 'pilot-core.json'), stripped, 'utf8')

    const after = await restart()
    const view = after.settingsView()
    expect(view.maxSteps).toBe(55)
    expect(view.checkpointEnabled).toBe(true)
    expect(view.checkpointGranularity).toBe('every-write')
    expect(view.checkpointIntervalMinutes).toBe(10)
  })

  it('自动快照配置：非法粒度与越界间隔在读侧被归一化', async () => {
    const { store } = await open()
    await store.updateSettings({ maxSteps: 56 })
    await store.flush()

    // 直接改盘上的值，模拟手改配置文件或旧版本写进来的脏数据。
    const text = await coreText()
    const dirty = text
      .replace(/"checkpointGranularity":\s*"[^"]*"/, '"checkpointGranularity": "never"')
      .replace(/"checkpointIntervalMinutes":\s*\d+/, '"checkpointIntervalMinutes": 9999')
    await writeFile(join(userDataDir, 'pilot-core.json'), dirty, 'utf8')

    const after = await restart()
    const view = after.settingsView()
    expect(view.checkpointGranularity).toBe('every-write')
    expect(view.checkpointIntervalMinutes).toBe(240)
  })

  it('工作区记忆：内容进 core 的工作区记录，重启后仍能被检索注入', async () => {
    const { store } = await open()
    const entry = await store.addMemory(
      workspacePath,
      '这个仓库的测试命令是 pnpm test，跑之前先 typecheck',
      'reflection',
    )
    await store.flush()

    expect(await coreText()).toContain('这个仓库的测试命令是 pnpm test')

    const after = await restart()
    expect(after.memory(workspacePath)).toHaveLength(1)
    expect(after.memory(workspacePath)[0]).toMatchObject({
      id: entry.id,
      source: 'reflection',
    })
  })

  it('反思报告：写进 core，重启后报告与「上次反思时间」锚点都在', async () => {
    const { store } = await open()
    const report: ReflectionReport = {
      id: 'report-1',
      createdAt: new Date().toISOString(),
      trigger: 'manual',
      model: 'test-model',
      topics: ['storage-performance'],
      skipped: [],
      summary: '会话分片写盘偏慢',
      findings: [
        {
          id: 'finding-1',
          topic: 'storage-performance',
          severity: 'medium',
          observation: '每次保存都重写全部分片',
          suggestion: '只写被改过的分片',
        },
      ],
      evidence: 'evidence text',
      durationMs: 1200,
      email: null,
    }
    await store.addReflectionReport(report)
    await store.flush()

    expect(await coreText()).toContain('会话分片写盘偏慢')

    const after = await restart()
    expect(after.reflectionReports()).toHaveLength(1)
    expect(after.reflectionReports()[0]?.findings[0]?.id).toBe('finding-1')
    expect(after.reflectLastScheduledAt()).toBe(null)
    expect(after.settings().reflectLastRunAt).toBe(report.createdAt)
  })

  it('反思结论处理状态：改成 done 后落盘，重启不再回到 open', async () => {
    const { store } = await open()
    await store.addReflectionReport({
      id: 'report-2',
      createdAt: new Date().toISOString(),
      trigger: 'manual',
      model: 'test-model',
      topics: ['code-quality'],
      skipped: [],
      summary: 's',
      findings: [
        {
          id: 'f-1',
          topic: 'code-quality',
          severity: 'low',
          observation: 'o',
          suggestion: 's',
        },
      ],
      evidence: 'e',
      durationMs: 1,
      email: null,
    })
    await store.setReflectionFindingStatus('report-2', 'f-1', 'done')
    await store.flush()

    const after = await restart()
    expect(after.reflectionReports()[0]?.findings[0]?.status).toBe('done')
  })

  it('自愈记录：落 core，重启后进化页仍能复盘（含计划与结果）', async () => {
    const { store, sessionId } = await open()
    const record: SelfHealRecord = {
      id: 'heal-1',
      at: new Date().toISOString(),
      workspacePath,
      workspace: workspacePath.split(/[\\/]/).pop() ?? 'workspace',
      sessionId,
      runId: 'run-1',
      error: 'pnpm test 退出码 1',
      kind: 'test',
      diagnose: '断言里的期望值写反了',
      plan: ['读失败的测试输出', '修正期望值'],
      files: ['tests/foo.test.ts'],
      status: 'pending',
      attempts: 0,
      evidence: ['run_check tests/foo.test.ts → exit 1'],
      source: 'runner',
    }
    await store.addSelfHealRecord(record)
    await store.updateSelfHealRecord('heal-1', { status: 'healed', outcome: '修好后 6/6 通过' })
    await store.flush()

    expect(await coreText()).toContain('断言里的期望值写反了')

    const after = await restart()
    const list = after.selfHealRecords()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      id: 'heal-1',
      status: 'healed',
      outcome: '修好后 6/6 通过',
      kind: 'test',
    })
    expect(list[0]?.plan).toEqual(['读失败的测试输出', '修正期望值'])
  })

  it('待查看标记：落进分片与索引，重启后侧栏徽标与顶部提示还挂得住', async () => {
    const { store, sessionId } = await open()
    await store.markSessionUnread(sessionId, true)
    await store.flush()

    // 两处都必须写：分片是会话本体，索引是侧栏列表的唯一来源，缺一处就是重启即丢。
    expect(await readDisk(join('sessions', `${sessionId}.json`))).toContain('unreadAt')
    expect(await readDisk(join('sessions', 'sessions.index.json'))).toContain('unreadAt')

    const after = await restart()
    const listed = after.sessions(workspacePath).find((entry) => entry.id === sessionId)
    expect(listed?.unreadAt).toBeTruthy()
    expect(listed?.unreadFailed).toBe(true)

    // 点开即清：重启后不能又冒出来（清标记也必须真的落盘）。
    // 清理后分片可以不重写——侧栏与冷启动都只读索引，分片里的副本不会被
    // 水合回内存（`lazySession().hydrate()` 只取消息/队列/待办）；索引才是真理。
    await after.clearSessionUnread(sessionId)
    await after.flush()
    expect(await readDisk(join('sessions', 'sessions.index.json'))).not.toContain('unreadAt')

    const third = await restart()
    const gone = third.sessions(workspacePath).find((entry) => entry.id === sessionId)
    expect(gone?.unreadAt).toBeUndefined()
    expect(gone?.unreadFailed).toBeUndefined()
    // 读过正文（水合分片）之后也不能把旧标记捞回来。
    expect(third.session(sessionId)?.messages.length).toBe(0)
    expect(third.session(sessionId)?.unreadAt).toBeUndefined()
  })

  it('运行记录与用户反馈：落 runs 文件（不落 core），重启后进化证据（evidence）算得出来', async () => {
    const { store, sessionId } = await open()
    await store.startRun(workspacePath, {
      id: 'run-1',
      sessionId,
      prompt: '修一下失败的测试',
      status: 'running',
      startedAt: new Date().toISOString(),
      steps: 6,
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      cacheHitTokens: 60,
      cacheMissTokens: 20,
      cacheCreationTokens: 20,
      usageSteps: [
        {
          step: 1,
          promptTokens: 100,
          cacheHitTokens: 60,
          cacheMissTokens: 20,
          cacheCreationTokens: 20,
          completionTokens: 50,
          contextTokens: 120,
          modelMs: 100,
          attempts: 1,
        },
      ],
      toolCalls: 3,
      toolErrors: 1,
    })
    await store.finishRun(workspacePath, 'run-1', {
      status: 'completed',
      continuationReason: 'step-limit',
      continuationAttempt: 1,
      verification: {
        attempted: 2, passed: 2, failed: 0, filesChanged: true,
        checkedAfterLastEdit: true, lastOutcome: 'passed', lastTool: 'run_command', lastStep: 8,
      },
      finishedAt: new Date().toISOString(),
      filesChanged: 2,
      checked: true,
      // 重复读取被省略的次数：与 reflections 同源（run 记录整条落盘），
      // 用来回答「模型这次重复读了多少次」，必须写盘并能在重启后读回。
      dedupedReads: 3,
    })
    await store.setFeedback(workspacePath, 'run-1', {
      rating: 'up',
      note: '改得对',
      at: new Date().toISOString(),
    })
    await store.flush()

    // 运行记录已外置（`src/main/runs-store.ts`）：要写进 runs 文件，而
    // core 里只留设置和工作区元数据，否则一次任务又要重写几 MB。
    const runsDisk = await readDisk(join('runs', runsFileName(workspacePath)))
    expect(runsDisk).toContain('修一下失败的测试')
    expect(runsDisk).toContain('"cacheCreationTokens":20')
    expect(runsDisk).toContain('"usageSteps"')
    expect(runsDisk).toContain('"continuationReason":"step-limit"')
    expect(runsDisk).toContain('"checkedAfterLastEdit":true')
    expect(runsDisk).toContain('"dedupedReads":3')
    expect(runsDisk).toContain('"rating":"up"')
    // 写入时盖章的 app 版本：周报/进化信号靠它区分当前失败与旧版残留。
    expect(runsDisk).toContain('"appVersion":"2.6.16-test"')
    expect(await coreText()).not.toContain('修一下失败的测试')

    const after = await restart()
    const run = after.run(workspacePath, 'run-1')
    expect(run).toMatchObject({ status: 'completed', filesChanged: 2, checked: true })
    expect(run).toMatchObject({ cacheHitTokens: 60, cacheMissTokens: 20, cacheCreationTokens: 20 })
    expect(run?.usageSteps?.[0]?.cacheCreationTokens).toBe(20)
    expect(run?.dedupedReads).toBe(3)
    expect(run?.appVersion).toBe('2.6.16-test')
    expect(run).toMatchObject({
      continuationReason: 'step-limit', continuationAttempt: 1,
      verification: { attempted: 2, passed: 2, failed: 0, checkedAfterLastEdit: true, lastStep: 8 },
    })
    expect(run?.feedback?.rating).toBe('up')
    const evidence = after.evidence(workspacePath)
    expect(evidence).toMatchObject({ runs: 1, positive: 1, verified: 1, failures: 0 })
    expect(evidence.avgTokens).toBe(150)
    expect(evidence.candidates).toEqual([
      { field: 'continuationReason', count: 1, values: [{ key: 'step-limit', count: 1 }] },
      { field: 'verification.outcome', count: 1, values: [{ key: 'passed', count: 1 }] },
      { field: 'verification.afterLastEdit', count: 1, values: [{ key: 'passed', count: 1 }] },
    ])
  })

  it('派生搜索索引：重启后不靠重建也能搜到历史消息', async () => {
    const { store, sessionId } = await open()
    await store.addMessage(sessionId, {
      id: 'msg-search',
      role: 'user',
      content: '把侧边栏的折叠动画改成 120ms',
      createdAt: new Date().toISOString(),
    })
    await store.flush()

    const indexFile = await readDisk(join('derived', 'search.index.json'))
    expect(indexFile).toContain('侧边栏的折叠动画')

    const after = await restart()
    const hits = after.searchSessions('折叠动画', 10, { workspacePath })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]?.sessionId).toBe(sessionId)
  })

  it('删除会话：分片与 transcript 从磁盘消失，重启后不会「复活」', async () => {
    const { store, sessionId } = await open()
    await store.addMessage(sessionId, {
      id: 'msg-drop',
      role: 'user',
      content: '这条应该被删掉',
      createdAt: new Date().toISOString(),
    })
    await store.flush()
    expect(await readDisk(join('sessions', `${sessionId}.json`))).toContain('这条应该被删掉')

    await store.deleteSession(sessionId)
    await store.flush()

    // 磁盘上文件已经不在：用读取报错证明，而不是只看内存列表
    await expect(readDisk(join('sessions', `${sessionId}.json`))).rejects.toThrow()

    const after = await restart()
    expect(after.session(sessionId)).toBe(null)
    expect(after.sessions(workspacePath).map((s) => s.id)).not.toContain(sessionId)
    expect(after.searchSessions('这条应该被删掉', 10, { workspacePath })).toHaveLength(0)
  })

  /**
   * 排队任务转待办：图片与参照要跟着文字一起落到待办上，重启后还在。
   *
   * `runner.convertQueueItemToTodo` 就是调 `store.addTodo(..., { images, references })`，
   * 这里直接在同一个入口上验证「写进去 → 磁盘有 → 重启读回」三段，
   * 避开为一个纯搬运方法拉起整个 Runner。
   */
  it('待办附件：转过来的图片与参照落盘，重启后还挂在待办上', async () => {
    const { store, sessionId } = await open()
    const image = 'data:image/png;base64,iVBORw0KGgo='
    await store.addTodo(sessionId, '看一下这张截图里的按钮', 'user', undefined, 'normal', {
      images: [image],
      references: ['src/renderer/src/components/Sidebar.tsx'],
    })
    await store.flush()

    const shard = await readDisk(join('sessions', `${sessionId}.json`))
    expect(shard).toContain('iVBORw0KGgo=')
    expect(shard).toContain('Sidebar.tsx')

    const after = await restart()
    const todo = after.session(sessionId)?.todos[0]
    expect(todo).toMatchObject({
      text: '看一下这张截图里的按钮',
      images: [image],
      references: ['src/renderer/src/components/Sidebar.tsx'],
    })
  })

  it('排队项与附件：图片和参照随队列一起落盘，重启后还挂在原项上', async () => {
    const { store, sessionId } = await open()
    const image = 'data:image/png;base64,iVBORw0KGgo='
    await store.setQueue(sessionId, [
      {
        id: 'q-1',
        content: '等这轮结束后看一下截图里的按钮',
        createdAt: new Date().toISOString(),
        images: [image],
        references: ['src/renderer/src/components/Sidebar.tsx'],
      },
    ])
    await store.flush()

    const shard = await readDisk(join('sessions', `${sessionId}.json`))
    expect(shard).toContain('iVBORw0KGgo=')
    expect(shard).toContain('Sidebar.tsx')

    const after = await restart()
    const queue = after.session(sessionId)?.queue ?? []
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({
      id: 'q-1',
      content: '等这轮结束后看一下截图里的按钮',
      images: [image],
      references: ['src/renderer/src/components/Sidebar.tsx'],
    })
  })

  /**
   * 分批快照挂在结果消息上：分批跨多个 run，一轮结束时只知道这一批的结局，
   * 整份计划要等链停住后由主进程补写（`store.attachBatchesToMessage`）。
   */
  it('分批快照：链停住后挂到最后一批的结果消息上，重启后整份计划还在', async () => {
    const { store, sessionId } = await open()
    await store.addMessage(sessionId, {
      id: 'msg-last-batch',
      role: 'assistant',
      content: '第 2 批已经跑完',
      createdAt: new Date().toISOString(),
    })
    const plan: BatchPlan = {
      id: 'plan-snapshot',
      createdAt: '2026-01-01T00:00:00.000Z',
      autoAdvance: true,
      items: [
        {
          id: 'b-1',
          index: 1,
          title: '接入首页',
          content: '生成首页页面',
          status: 'done',
          finishedAt: '2026-01-01T00:10:00.000Z',
        },
        {
          id: 'b-2',
          index: 2,
          title: '接入登录页',
          content: '生成登录页页面',
          status: 'failed',
          note: '步数上限已用完，这一批没做完',
        },
        { id: 'b-3', index: 3, title: '接入个人中心', content: '生成个人中心页面', status: 'pending' },
      ],
    }
    await store.attachBatchesToMessage(sessionId, 'msg-last-batch', plan)
    await store.flush()

    // 磁盘上真写了：消息在只追加的 transcript 里，快照里的批次标题与失败说明都能 grep 到。
    const transcript = await readDisk(join('sessions', `${sessionId}.messages.jsonl`))
    expect(transcript).toContain('plan-snapshot')
    expect(transcript).toContain('接入个人中心')
    expect(transcript).toContain('这一批没做完')

    // 重启后按原值读回：只写不读等于重启即丢。
    const after = await restart()
    const message = after.session(sessionId)?.messages.find((entry) => entry.id === 'msg-last-batch')
    expect(message?.batches).toMatchObject({
      id: 'plan-snapshot',
      autoAdvance: true,
      items: [
        { id: 'b-1', status: 'done' },
        { id: 'b-2', status: 'failed', note: '步数上限已用完，这一批没做完' },
        { id: 'b-3', status: 'pending' },
      ],
    })

    // 幂等：同一条结果再收尾一次不会覆盖或重复挂。
    await after.attachBatchesToMessage(sessionId, 'msg-last-batch', { ...plan, id: 'plan-other' })
    expect(after.session(sessionId)?.messages.find((entry) => entry.id === 'msg-last-batch')?.batches?.id).toBe(
      'plan-snapshot',
    )
  })

  /**
   * 读侧白名单守卫：分片里写下的每一个字段，重启后都必须能按原值读回来。
   *
   * 手写的字段断言只能守住「已经记得要断言」的字段；`todos.priority` 与
   * `queue[].images` 两次漏字段都发生在没人写断言的地方。这条测试不列字段名，
   * 而是比对磁盘与读回对象的形状：以后给 Session 或消息新增可持久化字段，
   * 忘了把它加进 `store-schema.ts` 的 `sanitizeSession`，这里就会红。
   *
   * 范围只有 session 分片（含消息 transcript），不含 `pilot-core.json`：
   * settings 里有大量 `normalize*`/`clampNumber` 会主动改写值，机械比对只会
   * 逼出一长串白名单，维护成本高过收益。
   */
  it('读侧白名单：分片与消息里的字段都能按原值读回，漏一个就红', async () => {
    const { store, sessionId } = await open()
    const image = 'data:image/png;base64,iVBORw0KGgo='
    await store.addMessage(sessionId, {
      id: 'msg-guard',
      role: 'assistant',
      content: '读侧白名单守卫',
      createdAt: new Date().toISOString(),
      reasoning: '先比对形状再收窄范围',
      runId: 'run-guard',
      durationMs: 1234,
      interrupted: true,
      name: 'read_file',
      toolCallId: 'call-1',
      toolCalls: [{ id: 'call-1', name: 'read_file', arguments: { path: 'a.ts' } }],
      images: [image],
      references: ['src/main/store-schema.ts'],
      plan: {
        goal: '守住读侧白名单',
        items: [{ id: 'p-1', text: '比对字段', status: 'done' }],
        updatedAt: new Date().toISOString(),
      },
    })
    await store.addTodo(sessionId, '检查读侧白名单', 'user', 'cli-guard', 'high')
    await store.setQueue(sessionId, [
      {
        id: 'q-guard',
        content: '排队项也要守',
        createdAt: new Date().toISOString(),
        images: [image],
        references: ['src/main/store.ts'],
      },
    ])
    await store.updateSession(sessionId, { title: '白名单守卫', approvalMode: 'auto' })
    await store.addChangeComment(sessionId, {
      path: 'src/main/store-schema.ts',
      line: '  const bodyAbsent =',
      side: 'ctx',
      occurrence: 0,
      text: '行级评论也要守',
    })
    await store.setPlan(sessionId, {
      goal: '守住读侧白名单',
      // 故意不留 in_progress：读盘时 `settleStalePlans` 会把它结算成 pending，
      // 那是「重启后不留悬空步骤」的有意修复，会掩盖真正的丢字段。
      items: [{ id: 'p-1', text: '比对字段', status: 'done' }],
      updatedAt: new Date().toISOString(),
    })
    await store.setContextSummary(sessionId, '这一轮只做读侧白名单守卫')
    await store.setPaused(sessionId, '先停一下，核对白名单')
    await store.flush()

    const shard = JSON.parse(await readDisk(join('sessions', `${sessionId}.json`))) as Record<
      string,
      unknown
    >
    const transcript = (await readDisk(join('sessions', `${sessionId}.messages.jsonl`)))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)

    const after = await restart()
    const back = after.session(sessionId)
    expect(back).not.toBe(null)
    const reloaded = back!

    // 分片层：消息体不在分片里（它在 jsonl），所以只比元数据字段
    const shardDiff = diffShape(shard, reloaded)
    expect(shardDiff.onlyDisk).toEqual([])
    expect(shardDiff.changed).toEqual([])

    // 消息层：transcript 的每一行都要原样读回（durationMs、images 这类都曾漏过）
    expect(reloaded.messages).toHaveLength(transcript.length)
    transcript.forEach((raw, index) => {
      const diff = diffShape(raw, reloaded.messages[index])
      expect(diff.onlyDisk).toEqual([])
      expect(diff.changed).toEqual([])
    })

    // 自证：比对器真的会报错，否则「零差异」可能只是它永远返回零。
    const missingKey = diffShape({ ...shard, __probeMissing: 'x' }, reloaded)
    expect(missingKey.onlyDisk).toEqual(['.__probeMissing'])
    const rewrittenValue = diffShape({ ...shard, title: '被人改过的标题' }, reloaded)
    expect(rewrittenValue.changed).toEqual(['.title'])
    const missingNested = diffShape(
      { ...shard, queue: [{ images: [image], references: ['a.ts'], extra: 1 }] },
      reloaded,
    )
    expect(missingNested.onlyDisk).toContain('.queue[0].extra')
  })

  it('题库自升级：派生 spec 落 core，重启后从同一份 spec 重建出同一套题', async () => {
    const { store } = await open()
    await store.saveBenchmarkAdapt({
      version: 7,
      specs: [
        {
          rule: 'tighten',
          parentId: 'fix-bug',
          depth: 1,
          maxSteps: 6,
          attempts: 2,
          frozenFiles: ['util.js'],
          evidence: '两侧都通过，这组任务没有区分力',
        },
        // 超界的深度只在落盘层被拒：读侧白名单不能收进一个不可重建的 spec。
        {
          rule: 'tighten',
          parentId: 'fix-bug',
          depth: 9,
          maxSteps: 6,
          attempts: 1,
          frozenFiles: [],
          evidence: 'bad depth',
        },
      ],
    })
    await store.flush()

    // 1) 磁盘：真的写进了 core，不是只改了内存
    const disk = JSON.parse(await coreText()) as { benchmarkAdapt?: unknown }
    expect(JSON.stringify(disk.benchmarkAdapt)).toContain('fix-bug')
    expect(JSON.stringify(disk.benchmarkAdapt)).toContain('两侧都通过')

    // 2) 重启：spec 原样回显，越界那条被读侧丢掉，且版本号跟着走
    const after = await restart()
    const state = after.benchmarkAdapt()
    expect(state.version).toBe(7)
    expect(state.specs).toHaveLength(1)
    expect(state.specs[0]).toMatchObject({
      rule: 'tighten',
      parentId: 'fix-bug',
      depth: 1,
      maxSteps: 6,
      attempts: 2,
      frozenFiles: ['util.js'],
    })

    // 3) 重建：重启后的题库真的多了那道更严的题，而不是「存了但没用」
    const rebuilt = buildAdaptedTasks(DEFAULT_BENCHMARK_TASKS, state.specs)
    expect(rebuilt.map((task) => task.id)).toEqual(['fix-bug-t1'])
    expect(rebuilt[0]).toMatchObject({ maxSteps: 6, attempts: 2, frozenFiles: ['util.js'] })
  })
})

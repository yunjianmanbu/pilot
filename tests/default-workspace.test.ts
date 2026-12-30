/**
 * 默认工作区的四件事必须真落盘、真建目录：
 *   1. 首次启动自动准备「文档 / Pilot」并设为当前工作区；
 *   2. 顶栏「新建任务」不给路径时落到默认工作区，不弹选文件夹；
 *   3. 开启「每个任务一个文件夹」后，任务目录是主工作区下的 TASK-*，
 *      会话仍归属主工作区（parentWorkspacePath），否则侧栏会多出一堆同名分组；
 *   4. 换默认工作区位置是「复制 + 校对 + 切设置」，运行中的任务不迁移。
 *
 * 与 persist-roundtrip 同样两头下注：磁盘上必须能读到，新 Store 必须能回显。
 */
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let userDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
    getLocale: () => 'zh-CN',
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

const cleanups: string[] = []
let root = ''

async function coreText(): Promise<string> {
  return readFile(join(userDataDir, 'pilot-core.json'), 'utf8')
}

async function restart(): Promise<Store> {
  const store = new Store()
  await store.load()
  return store
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-default-ws-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
})

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('默认工作区', () => {
  it('首次启动建出「文档 / Pilot」、登记为当前工作区并落盘', async () => {
    const seeded = join(root, 'Documents', 'Pilot')
    const store = new Store()
    await store.load()
    const path = await store.ensureDefaultWorkspace(seeded)

    expect(path).toBeTruthy()
    expect(store.activeWorkspace()).toBe(path)
    expect(store.workspaces().map((workspace) => workspace.path)).toContain(path)
    // 磁盘上真有这两件东西：目录本身，以及记住它的设置。
    expect(await coreText()).toContain('defaultWorkspacePath')

    const reopened = await restart()
    expect(reopened.settings().defaultWorkspacePath).toBe(path)
    expect(reopened.workspaces().map((workspace) => workspace.path)).toContain(path)
  })

  it('已有工作区的老用户：默认仍落在 Pilot 自己的目录，不接管他的项目', async () => {
    const own = join(root, 'my-project')
    const systemDir = join(root, 'Documents', 'Pilot')
    await mkdir(own, { recursive: true })
    const store = new Store()
    await store.load()
    await store.addWorkspace(own)
    const seeded = await store.ensureDefaultWorkspace(systemDir)
    const systemReal = await realpath(systemDir)
    const ownReal = await realpath(own)

    // 用户从没指定过默认工作区。挑他最早添加的项目等于替他决定「下次还写这个」，
    // 而这个决定只取决于他当初先加了谁——所以一律落到 Pilot 自己的目录。
    expect(seeded).toBe(systemReal)
    expect(store.settings().defaultWorkspacePath).toBe(systemReal)
    expect(store.defaultWorkspacePath()).toBe(systemReal)
    expect(store.settings().defaultWorkspacePinned).toBe(false)
    // 他自己加的项目还在，只是不再是默认。
    expect(store.workspaces().map((workspace) => workspace.path)).toContain(ownReal)

    const reopened = await restart()
    expect(reopened.settings().defaultWorkspacePath).toBe(systemReal)
    expect(reopened.defaultWorkspacePath()).toBe(systemReal)
  })

  it('老版本自动挑出来的默认值，升级后被换回 Pilot 目录', async () => {
    const own = join(root, 'my-project')
    const systemDir = join(root, 'Documents', 'Pilot')
    await mkdir(own, { recursive: true })
    const ownReal = await realpath(own)
    const store = new Store()
    await store.load()
    await store.addWorkspace(own)
    // 旧版本会把「列表里最早那个工作区」直接写进 defaultWorkspacePath，
    // 磁盘上没有 defaultWorkspacePinned：这正是「我没设过，它却自己选了」。
    const raw = JSON.parse(await coreText()) as { settings: Record<string, unknown> }
    raw.settings.defaultWorkspacePath = ownReal
    delete raw.settings.defaultWorkspacePinned
    await writeFile(join(userDataDir, 'pilot-core.json'), JSON.stringify(raw), 'utf8')

    const upgraded = await restart()
    const seeded = await upgraded.ensureDefaultWorkspace(systemDir)

    expect(seeded).toBe(await realpath(systemDir))
    expect(upgraded.settings().defaultWorkspacePath).toBe(await realpath(systemDir))
    // 系统默认工作区下默认每个任务一个文件夹，落点是它下面的 TASK-*。
    expect((await upgraded.createSession('')).workspacePath.startsWith(await realpath(systemDir))).toBe(true)
  })

  it('多个工作区时，默认值不跟列表顺序、也不跟当前打开的工作区跑', async () => {
    const first = join(root, 'first')
    const current = join(root, 'current')
    const systemDir = join(root, 'Documents', 'Pilot')
    await mkdir(first, { recursive: true })
    await mkdir(current, { recursive: true })
    const store = new Store()
    await store.load()
    await store.addWorkspace(first)
    await store.addWorkspace(current)
    const currentReal = await realpath(current)
    expect(store.activeWorkspace()).toBe(currentReal)

    const seeded = await store.ensureDefaultWorkspace(systemDir)
    const systemReal = await realpath(systemDir)

    expect(seeded).toBe(systemReal)
    expect(store.settings().defaultWorkspacePath).toBe(systemReal)
    expect(store.defaultWorkspacePath()).toBe(systemReal)
    // 当前打开的目录不被抢走：默认工作区只是新建任务的落点。
    expect(store.activeWorkspace()).toBe(currentReal)
    expect((await store.createSession('')).workspacePath.startsWith(systemReal)).toBe(true)
  })

  it('用户指定的默认工作区被删掉后，退回 Pilot 目录而不是顺手接管别的工作区', async () => {
    const gone = join(root, 'gone')
    const alive = join(root, 'alive')
    const systemDir = join(root, 'Documents', 'Pilot')
    await mkdir(gone, { recursive: true })
    await mkdir(alive, { recursive: true })
    const store = new Store()
    await store.load()
    const goneRec = await store.addWorkspace(gone)
    await store.addWorkspace(alive)
    await store.updateSettings({ defaultWorkspacePath: goneRec.path })
    await rm(gone, { recursive: true, force: true })

    const seeded = await store.ensureDefaultWorkspace(systemDir)

    expect(seeded).toBe(await realpath(systemDir))
    expect(store.settings().defaultWorkspacePinned).toBe(false)
    expect(store.settings().defaultWorkspacePath).not.toBe(await realpath(alive))
  })

  it('用户把默认工作区清空后重启，系统补回 Pilot 目录', async () => {
    const own = join(root, 'my-project')
    const systemDir = join(root, 'Documents', 'Pilot')
    await mkdir(own, { recursive: true })
    const store = new Store()
    await store.load()
    await store.addWorkspace(own)
    await store.updateSettings({ defaultWorkspacePath: '' })
    expect(store.settings().defaultWorkspacePath).toBe('')
    expect(store.settings().defaultWorkspacePinned).toBe(false)

    // 重启：设置里为空 ⇒ 启动流程重新准备，不留下「未设置」。
    const reopened = await restart()
    const seeded = await reopened.ensureDefaultWorkspace(systemDir)
    const systemReal = await realpath(systemDir)

    expect(seeded).toBe(systemReal)
    expect(reopened.settings().defaultWorkspacePath).toBe(systemReal)
    expect((await reopened.createSession('')).workspacePath.startsWith(systemReal)).toBe(true)
  })

  it('系统默认工作区下默认每个任务一个文件夹，任务落到 TASK-* 子目录并归属主工作区', async () => {
    const seeded = join(root, 'Documents', 'Pilot')
    const store = new Store()
    await store.load()
    const parent = (await store.ensureDefaultWorkspace(seeded))!

    // 系统默认工作区是大家共用的工作台：没亲手设过开关时默认开。
    expect(store.settingsView().taskFolderMode).toBe(true)
    const task = await store.createSession(parent, { title: '整理资料' })
    // 会话自己的目录是 TASK-<时间戳>-<标题>，仍归属主工作区。
    expect(task.workspacePath.startsWith(parent)).toBe(true)
    expect(task.workspacePath).not.toBe(parent)
    expect(task.workspacePath.split(/[\\/]/).pop()).toMatch(/^TASK-\d{8}-\d{6}/)
    const summary = store.sessions(parent).find((entry) => entry.id === task.id)
    expect(summary?.parentWorkspacePath).toBe(parent)
    // 主工作区的列表里必须能看见这个任务，否则用户以为没建成功。
    expect(store.sessions(parent).some((entry) => entry.id === task.id)).toBe(true)

    const reopened = await restart()
    expect(reopened.settingsView().taskFolderMode).toBe(true)
    const restored = reopened.session(task.id)
    expect(restored?.workspacePath).toBe(task.workspacePath)
  })

  it('亲手关掉「每个任务一个文件夹」后落回默认工作区本身，重启后仍常关', async () => {
    const seeded = join(root, 'Documents', 'Pilot')
    const store = new Store()
    await store.load()
    const parent = (await store.ensureDefaultWorkspace(seeded))!

    await store.updateSettings({ taskFolderMode: false })
    expect(store.settingsView().taskFolderMode).toBe(false)
    expect((await store.createSession('')).workspacePath).toBe(parent)

    const reopened = await restart()
    expect(reopened.settingsView().taskFolderMode).toBe(false)
    expect((await reopened.createSession('')).workspacePath).toBe(parent)
  })

  it('用户自己添加的工作区不建任务目录：开关开着也共用目录本身', async () => {
    const seeded = join(root, 'Documents', 'Pilot')
    const own = join(root, 'manbu-email-workspace')
    await mkdir(own, { recursive: true })
    const store = new Store()
    await store.load()
    const parent = (await store.ensureDefaultWorkspace(seeded))!
    const added = await store.addWorkspace(own)
    // 系统默认工作区下开关默认开着，但只对默认工作区生效。
    expect(store.settingsView().taskFolderMode).toBe(true)

    const task = await store.createSession(added.path, { title: '开发邮箱' })
    expect(task.workspacePath).toBe(added.path)
    // 自己添加的目录根里没有多出 TASK-*，也没有登记子工作区。
    expect((await readdir(added.path)).filter((name) => name.startsWith('TASK-'))).toEqual([])
    expect(store.workspaces().some((entry) => entry.parentPath === added.path)).toBe(false)
    // 默认工作区下仍然每个任务一个文件夹。
    const inDefault = await store.createSession('', { title: '整理资料' })
    expect(inDefault.workspacePath.startsWith(`${parent}`)).toBe(true)
    expect(inDefault.workspacePath).not.toBe(parent)

    const reopened = await restart()
    expect((await reopened.createSession(added.path, { title: '重启后' })).workspacePath).toBe(
      added.path,
    )
    expect((await readdir(added.path)).filter((name) => name.startsWith('TASK-'))).toEqual([])
  })

  it('旧版存下的 taskFolderMode:false 没有「亲手改过」标记时，系统默认工作区下升级后仍默认勾选', async () => {
    const seeded = join(root, 'Documents', 'Pilot')
    const store = new Store()
    await store.load()
    const parent = (await store.ensureDefaultWorkspace(seeded))!
    // 旧版设置页保存时会把当时显示的 false 一起写进盘里（那时还没有 pinned 标记）。
    await store.updateSettings({ taskFolderMode: true })
    const core = JSON.parse(await coreText()) as { settings: Record<string, unknown> }
    core.settings['taskFolderMode'] = false
    delete core.settings['taskFolderModePinned']
    await writeFile(join(userDataDir, 'pilot-core.json'), JSON.stringify(core, null, 2), 'utf8')

    const reopened = await restart()
    expect(reopened.settingsView().taskFolderMode).toBe(true)
    const task = await reopened.createSession(parent, { title: '旧状态升级' })
    expect(task.workspacePath.startsWith(`${parent}`)).toBe(true)
    expect(task.workspacePath).not.toBe(parent)
  })

  it('用户自己指定的默认工作区不默认勾选；未亲手设过开关时跟随默认工作区类型', async () => {
    const seeded = join(root, 'Documents', 'Pilot')
    const own = join(root, 'my-project')
    await mkdir(own, { recursive: true })
    const store = new Store()
    await store.load()
    await store.ensureDefaultWorkspace(seeded)
    await store.addWorkspace(own)

    // 保存别的设置时界面会把当前显示的 true 一起带上：不算亲手改过开关。
    await store.updateSettings({ taskFolderMode: true })
    expect(store.settingsView().taskFolderMode).toBe(true)

    // 换成自己指定的默认工作区后，开关回到默认（关），任务落在目录本身。
    await store.updateSettings({ defaultWorkspacePath: own })
    const ownReal = await realpath(own)
    expect(store.settingsView().taskFolderMode).toBe(false)
    expect((await store.createSession('')).workspacePath).toBe(ownReal)
  })

  it('换位置先复制并校对，设置与任务目录一起搬，旧目录留着', async () => {
    const seeded = join(root, 'Documents', 'Pilot')
    const store = new Store()
    await store.load()
    const parent = (await store.ensureDefaultWorkspace(seeded))!
    await store.updateSettings({ taskFolderMode: true })
    const task = await store.createSession(parent, { title: 'a' })
    await writeFile(join(task.workspacePath, 'note.md'), 'hello', 'utf8')

    const target = join(root, 'Pilot2')
    const moved = await store.migrateDefaultWorkspace(target)

    expect(moved).toBeTruthy()
    expect(store.settings().defaultWorkspacePath).toBe(moved)
    expect(store.activeWorkspace()).toBe(moved)
    // 复制而不是移动：源目录与文件都还在。
    expect(await readFile(join(task.workspacePath, 'note.md'), 'utf8')).toBe('hello')
    expect(
      await readFile(join(moved, task.workspacePath.split(/[\\/]/).pop()!, 'note.md'), 'utf8'),
    ).toBe('hello')
    // 会话跟着换到新目录，不会指向已经不登记的旧工作区记录。
    const movedSession = store.session(task.id)
    expect(movedSession?.workspacePath.startsWith(moved)).toBe(true)
    expect(store.sessions(moved).some((entry) => entry.id === task.id)).toBe(true)

    const reopened = await restart()
    expect(reopened.settings().defaultWorkspacePath).toBe(moved)
    expect(reopened.session(task.id)?.workspacePath.startsWith(moved)).toBe(true)
  })

  it('有任务在跑时拒绝迁移，设置和目录都不动', async () => {
    const seeded = join(root, 'Documents', 'Pilot')
    const store = new Store()
    await store.load()
    const parent = (await store.ensureDefaultWorkspace(seeded))!
    const task = await store.createSession(parent)
    store.setRunning(task.id, true)

    await expect(store.migrateDefaultWorkspace(join(root, 'Pilot2'))).rejects.toThrow()
    expect(store.settings().defaultWorkspacePath).toBe(parent)
  })

  it('启动时把当前工作区对齐到默认工作区，重启后仍从默认工作区开始', async () => {
    const def = join(root, 'default-home')
    const browsed = join(root, 'browsed')
    await mkdir(def, { recursive: true })
    await mkdir(browsed, { recursive: true })
    const store = new Store()
    await store.load()
    await store.addWorkspace(def)
    await store.addWorkspace(browsed)
    await store.updateSettings({ defaultWorkspacePath: def })
    // 用户上次浏览停在 browsed：重启前 activeWorkspace 就是它。
    expect(store.activeWorkspace()).toBe(await realpath(browsed))

    const preferred = await store.alignStartupWorkspace()

    expect(preferred).toBe(await realpath(def))
    expect(store.activeWorkspace()).toBe(await realpath(def))
    const reopened = await restart()
    expect(reopened.activeWorkspace()).toBe(await realpath(def))
  })

  it('默认工作区未登记时不强行改当前工作区，不把用户推进不存在的目录', async () => {
    const current = join(root, 'current')
    await mkdir(current, { recursive: true })
    const store = new Store()
    await store.load()
    await store.addWorkspace(current)
    // 设置里写一个从未登记过的路径（用户手动删掉了那个工作区分组）。
    await store.updateSettings({ defaultWorkspacePath: join(root, 'never-registered') })

    expect(await store.alignStartupWorkspace()).toBeNull()
    expect(store.activeWorkspace()).toBe(await realpath(current))
  })

  it('系统准备的默认工作区不会在启动时把当前浏览抢走', async () => {
    const project = join(root, 'project')
    const systemDir = join(root, 'Documents', 'Pilot')
    await mkdir(project, { recursive: true })
    const store = new Store()
    await store.load()
    await store.addWorkspace(project)
    // 系统目录这时还不存在：由 `ensureDefaultWorkspace()` 建出来并登记，
    // 这正是首次启动的真实顺序（先有他自己加的项目，再有 Pilot 自己的目录）。
    // 用户上次停在自己的项目里；默认落点是系统准备的 Pilot 目录。
    const seeded = await store.ensureDefaultWorkspace(systemDir)
    expect(seeded).toBe(await realpath(systemDir))
    expect(store.settings().defaultWorkspacePinned).toBe(false)
    await store.setActiveWorkspace(await realpath(project))

    // 没指定过默认位置的人，开机就该停在昨天那个项目，而不是被拉去空目录。
    expect(await store.alignStartupWorkspace()).toBeNull()
    expect(store.activeWorkspace()).toBe(await realpath(project))
    // 但「新建任务」仍然落到默认工作区（默认每个任务一个文件夹，所以是它下面的 TASK-*）。
    expect((await store.createSession('')).workspacePath.startsWith(await realpath(systemDir))).toBe(true)
  })

  it('默认工作区与任务目录开关能真落盘并在重启后回显', async () => {
    const seeded = join(root, 'Documents', 'Pilot')
    const store = new Store()
    await store.load()
    await store.ensureDefaultWorkspace(seeded)
    await store.updateSettings({ defaultWorkspacePath: seeded, taskFolderMode: true })

    const disk = await coreText()
    expect(disk).toContain('"taskFolderMode":true')

    const reopened = await restart()
    expect(reopened.settings().defaultWorkspacePath).toBe(seeded)
    expect(reopened.settings().taskFolderMode).toBe(true)
    expect(reopened.defaultWorkspacePath()).toBe(seeded)
  })

  it('删会话时收掉它独占的空 TASK 目录与登记，重启后也不会再出现', async () => {
    const seeded = join(root, 'Documents', 'Pilot')
    const store = new Store()
    await store.load()
    const parent = (await store.ensureDefaultWorkspace(seeded))!
    const task = await store.createSession(parent, { title: '整理资料' })
    expect(task.workspacePath).not.toBe(parent)
    expect(store.workspaces().some((w) => w.path === task.workspacePath)).toBe(true)

    await store.deleteSession(task.id)

    // 磁盘上是真删了，不是只把登记抹掉。
    await expect(stat(task.workspacePath)).rejects.toThrow()
    expect(store.workspaces().some((w) => w.path === task.workspacePath)).toBe(false)
    expect(JSON.parse(await coreText()).workspaces.some((w: { path: string }) => w.path === task.workspacePath)).toBe(false)
    const reopened = await restart()
    expect(reopened.workspaces().some((w) => w.path === task.workspacePath)).toBe(false)
  })

  it('任务目录里有用户文件时删会话不删目录，文件原样保留', async () => {
    const seeded = join(root, 'Documents', 'Pilot')
    const store = new Store()
    await store.load()
    const parent = (await store.ensureDefaultWorkspace(seeded))!
    const task = await store.createSession(parent)
    await writeFile(join(task.workspacePath, 'notes.md'), 'keep me', 'utf8')

    await store.deleteSession(task.id)

    expect(await readFile(join(task.workspacePath, 'notes.md'), 'utf8')).toBe('keep me')
    expect(store.workspaces().some((w) => w.path === task.workspacePath)).toBe(true)
  })

  it('启动时收掉无会话认领的空 TASK 目录，有会话的和非空的不动', async () => {
    const seeded = join(root, 'Documents', 'Pilot')
    const store = new Store()
    await store.load()
    const parent = (await store.ensureDefaultWorkspace(seeded))!
    const live = await store.createSession(parent, { title: '在用的会话' })

    // 老版本留下三种东西：登记过但已经没有会话的空目录、没登记的空目录、
    // 没登记但里面写了文件的目录。会话记录真的从盘上没了再重启，模拟旧状态。
    const legacy = await store.createSession(parent, { title: '早就删掉的会话' })
    await rm(join(userDataDir, 'sessions', `${legacy.id}.json`), { force: true })
    await rm(join(userDataDir, 'sessions', `${legacy.id}.messages.jsonl`), { force: true })
    await rm(join(userDataDir, 'sessions', 'sessions.index.json'), { force: true })
    const bare = join(parent, 'TASK-20261225-010039')
    const kept = join(parent, 'TASK-20261225-010040')
    await mkdir(bare, { recursive: true })
    await mkdir(kept, { recursive: true })
    await writeFile(join(kept, 'draft.md'), 'user file', 'utf8')
    await writeFile(join(parent, 'TASK-20260101-000000-diary.md'), 'not a dir', 'utf8')

    const reopened = await restart()

    // 登记过的那份：目录与登记一起没了。
    await expect(stat(legacy.workspacePath)).rejects.toThrow()
    expect(reopened.workspaces().some((w) => w.path === legacy.workspacePath)).toBe(false)
    // 没登记的空目录也没了；有文件的目录和文件本身都还在。
    await expect(stat(bare)).rejects.toThrow()
    expect((await stat(join(kept, 'draft.md'))).isFile()).toBe(true)
    // 有会话认领的目录不动（哪怕它是空的）。
    expect((await stat(live.workspacePath)).isDirectory()).toBe(true)
    expect(reopened.workspaces().some((w) => w.path === live.workspacePath)).toBe(true)
  })
})

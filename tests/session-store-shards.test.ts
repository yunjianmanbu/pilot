import { mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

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
import {
  dialogueAfterStream,
  dialogueAroundStream,
  dialoguePage,
  dialoguePageAfter,
  dialoguePageAround,
  dialogueWindowWants,
  diskTailPage,
  sessionPage,
} from '../src/main/session-page'
import { getSession } from '../src/main/companion/handlers/views'
import type { CompanionServer } from '../src/main/companion/server'
import type { StoredMessage } from '../src/shared/types'
import {
  CORE_FILE,
  DERIVED_DIR,
  LEGACY_FILE,
  SEARCH_INDEX_FILE,
  SESSIONS_DIR,
  SESSION_INDEX_FILE,
  SessionStorage,
  messagesFileName,
  shardFileName,
} from '../src/main/session-store'

const cleanups: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

interface Fixture {
  store: Store
  root: string
  dir: string
  workspacePath: string
}

async function setup(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-shards-'))
  cleanups.push(root)
  userDataDir = join(root, 'user-data')
  const workspacePath = join(root, 'workspace')
  await mkdir(workspacePath, { recursive: true })
  const store = new Store()
  await store.load()
  const workspace = await store.addWorkspace(workspacePath)
  return { store, root, dir: userDataDir, workspacePath: workspace.path }
}

function message(id: string, content: string) {
  return {
    id,
    role: 'user' as const,
    content,
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

async function names(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort()
}

describe('sharded session persistence', () => {
  it('writes a core file, a summary index and one shard per session', async () => {
    const { store, dir, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    await store.addMessage(session.id, message('message-1', '重构登录流程'))
    await store.flush()

    expect(await names(dir)).toEqual([CORE_FILE, DERIVED_DIR, SESSIONS_DIR].sort())
    expect(await names(join(dir, SESSIONS_DIR))).toEqual(
      [SESSION_INDEX_FILE, shardFileName(session.id), messagesFileName(session.id)].sort(),
    )
    // The transcript lives in the append-only file, not the metadata shard.
    const shard = JSON.parse(await readFile(join(dir, SESSIONS_DIR, shardFileName(session.id)), 'utf8'))
    expect(shard.messages).toBeUndefined()
    const lines = (await readFile(join(dir, SESSIONS_DIR, messagesFileName(session.id)), 'utf8'))
      .trim()
      .split('\n')
    expect(lines).toHaveLength(1)

    const index = JSON.parse(await readFile(join(dir, SESSIONS_DIR, SESSION_INDEX_FILE), 'utf8'))
    expect(index.sessions).toHaveLength(1)
    expect(index.sessions[0].id).toBe(session.id)
    expect(index.sessions[0].messageCount).toBe(1)
    // The index is summaries only: no transcript in the startup read.
    expect(index.sessions[0].messages).toBeUndefined()

    const core = JSON.parse(await readFile(join(dir, CORE_FILE), 'utf8'))
    expect(core.sessions).toBeUndefined()
    expect(core.activeWorkspace).toBe(workspacePath)
  })

  it('lists summaries without reading transcripts off disk', async () => {
    const { store, dir, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    await store.addMessage(session.id, message('message-1', '第一条'))
    await store.addMessages(session.id, [message('message-2', '第二条')])
    await store.flush()

    // A shard that cannot be parsed stands in for "never opened".
    await writeFile(join(dir, SESSIONS_DIR, shardFileName(session.id)), '{not json', 'utf8')

    const reopened = new Store()
    await reopened.load()
    const summary = reopened.sessions(workspacePath)[0]
    expect(summary?.id).toBe(session.id)
    expect(summary?.messageCount).toBe(2)
    expect(reopened.session(session.id)?.messages).toEqual([])
  })

  it('does not overwrite a shard it failed to read', async () => {
    const { store, dir, workspacePath } = await setup()
    const kept = await store.createSession(workspacePath)
    const edited = await store.createSession(workspacePath)
    await store.addMessage(kept.id, message('message-1', '保留这条'))
    await store.flush()

    const keptPath = join(dir, SESSIONS_DIR, shardFileName(kept.id))
    const original = await readFile(keptPath, 'utf8')
    await writeFile(keptPath, '{oops', 'utf8')

    const reopened = new Store()
    await reopened.load()
    // Touch the broken session, then edit a different one and save.
    expect(reopened.session(kept.id)?.messages).toEqual([])
    await reopened.addMessage(edited.id, message('message-2', '新的'))
    expect(await readFile(keptPath, 'utf8')).toBe('{oops')
    expect(original).toContain('保留这条')
  })

  it('deletes the shard and the search entry with the session', async () => {
    const { store, dir, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    await store.addMessage(session.id, message('message-1', '要删掉的对话'))
    await store.flush()
    expect(await names(join(dir, SESSIONS_DIR))).toContain(shardFileName(session.id))

    await store.deleteSession(session.id)
    await store.flush()

    expect(await names(join(dir, SESSIONS_DIR))).not.toContain(shardFileName(session.id))
    const search = JSON.parse(
      await readFile(join(dir, DERIVED_DIR, SEARCH_INDEX_FILE), 'utf8'),
    )
    expect(search.sessions[session.id]).toBeUndefined()
    expect(store.searchSessions('要删掉的对话')).toHaveLength(0)
  })

  it('rebuilds the search cache from shards after it is deleted', async () => {
    const { store, dir, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    await store.addMessage(session.id, message('message-1', '重构登录流程并补测试'))
    await store.flush()
    expect(await names(join(dir, DERIVED_DIR))).toContain(SEARCH_INDEX_FILE)

    await rm(join(dir, DERIVED_DIR), { recursive: true, force: true })

    const reopened = new Store()
    await reopened.load()
    const hits = reopened.searchSessions('登录流程')
    expect(hits).toHaveLength(1)
    expect(hits[0]?.sessionId).toBe(session.id)
    // Rebuilding also refreshes the cache for the next start.
    await reopened.flush()
    expect(await names(join(dir, DERIVED_DIR))).toContain(SEARCH_INDEX_FILE)
  })

  it('searches a session whose transcript is still on disk', async () => {
    const { store, dir, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    await store.addMessage(session.id, message('message-1', '只在磁盘上的内容'))
    await store.flush()

    const reopened = new Store()
    await reopened.load()
    await unlink(join(dir, SESSIONS_DIR, shardFileName(session.id)))
    await unlink(join(dir, SESSIONS_DIR, messagesFileName(session.id)))
    const hits = reopened.searchSessions('磁盘')
    expect(hits.map((hit) => hit.sessionId)).toEqual([session.id])
  })

  it('recovers a shard the index does not mention', async () => {
    const { store, dir, workspacePath } = await setup()
    const first = await store.createSession(workspacePath)
    const second = await store.createSession(workspacePath)
    await store.addMessage(first.id, message('message-1', '第一个会话'))
    await store.addMessage(second.id, message('message-2', '第二个会话'))
    await store.flush()

    const indexPath = join(dir, SESSIONS_DIR, SESSION_INDEX_FILE)
    const index = JSON.parse(await readFile(indexPath, 'utf8'))
    index.sessions = index.sessions.filter((entry: { id: string }) => entry.id !== first.id)
    await writeFile(indexPath, JSON.stringify(index), 'utf8')

    const reopened = new Store()
    await reopened.load()
    expect(reopened.session(first.id)?.messages).toHaveLength(1)
    expect(reopened.session(second.id)?.messages).toHaveLength(1)
  })

  it('appends new messages without rewriting the transcript', async () => {
    const { store, dir, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    await store.addMessage(session.id, message('message-1', '第一条'))
    await store.flush()

    const transcript = join(dir, SESSIONS_DIR, messagesFileName(session.id))
    const first = await readFile(transcript, 'utf8')

    const append = vi.spyOn(SessionStorage.prototype, 'appendSessionMessages')
    const rewrite = vi.spyOn(SessionStorage.prototype, 'writeSessionMessages')
    await store.addMessage(session.id, message('message-2', '第二条'))
    await store.flush()

    expect(rewrite).not.toHaveBeenCalled()
    expect(append).toHaveBeenCalledTimes(1)
    const second = await readFile(transcript, 'utf8')
    // The original bytes are untouched: the new message was appended.
    expect(second.startsWith(first)).toBe(true)
    expect(second.trim().split('\n')).toHaveLength(2)
  })

  it('rewrites the transcript after a message is edited', async () => {
    const { store, dir, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    await store.addMessages(session.id, [
      message('message-1', '原来'),
      message('message-2', '之后'),
    ])
    await store.flush()

    const rewrite = vi.spyOn(SessionStorage.prototype, 'writeSessionMessages')
    await store.rewriteUserMessage(session.id, 'message-1', '改过', 'run-1')
    await store.flush()

    expect(rewrite).toHaveBeenCalledTimes(1)
    const transcript = join(dir, SESSIONS_DIR, messagesFileName(session.id))
    const lines = (await readFile(transcript, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!).content).toBe('改过')
  })

  it('removes the final unanswered instruction from the transcript', async () => {
    const { store, dir, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    await store.addMessages(session.id, [
      message('message-1', '已经回复'),
      {
        id: 'message-2',
        role: 'assistant' as const,
        content: '回答',
        createdAt: '2026-01-01T00:00:01.000Z',
      },
      message('message-3', '还没有回复'),
    ])
    await store.flush()

    const rewrite = vi.spyOn(SessionStorage.prototype, 'writeSessionMessages')
    const removed = await store.deleteInstruction(session.id, 'message-3')
    await store.flush()

    expect(removed).toBe(1)
    expect(rewrite).toHaveBeenCalledTimes(1)
    expect(store.session(session.id)?.messages.map((item) => item.id)).toEqual([
      'message-1',
      'message-2',
    ])
    const transcript = join(dir, SESSIONS_DIR, messagesFileName(session.id))
    const lines = (await readFile(transcript, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(2)
  })

  it('deletes an instruction together with every message generated after it', async () => {
    const { store, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    await store.addMessages(session.id, [
      message('message-1', '指令'),
      {
        id: 'message-2',
        role: 'assistant' as const,
        content: '回答',
        createdAt: '2026-01-01T00:00:01.000Z',
      },
    ])
    // 时间线语义：回复只能挂在它回答的那条指令下，删指令就一并丢掉后面的输出，
    // 否则会留下永远回放不出来的孤儿消息。返回被删掉的条数。
    await expect(store.deleteInstruction(session.id, 'message-1')).resolves.toBe(2)
    expect(store.session(session.id)?.messages).toEqual([])
  })

  it('persists the cascade so a restart reads the shortened transcript back', async () => {
    const { store, dir, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    await store.addMessages(session.id, [
      message('message-1', '保留的指令'),
      {
        id: 'message-2',
        role: 'assistant' as const,
        content: '保留的回答',
        createdAt: '2026-01-01T00:00:01.000Z',
      },
      message('message-3', '要删的指令'),
      {
        id: 'message-4',
        role: 'assistant' as const,
        content: '要删的回答',
        createdAt: '2026-01-01T00:00:03.000Z',
      },
    ])
    await store.flush()

    expect(await store.deleteInstruction(session.id, 'message-3')).toBe(2)
    await store.flush()

    // The bytes on disk must already be the shortened transcript: a reload that
    // still merged the old tail would leave the deleted answer on screen.
    const transcript = join(dir, SESSIONS_DIR, messagesFileName(session.id))
    const raw = await readFile(transcript, 'utf8')
    expect(raw).toContain('保留的指令')
    expect(raw).not.toContain('要删的')

    const reopened = new Store()
    await reopened.load()
    expect(reopened.session(session.id)?.messages.map((item) => item.id)).toEqual([
      'message-1',
      'message-2',
    ])
  })

  it('refuses to delete an answer or a continuation marker', async () => {
    const { store, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    await store.addMessages(session.id, [
      message('message-1', '指令'),
      {
        id: 'message-2',
        role: 'assistant' as const,
        content: '回答',
        createdAt: '2026-01-01T00:00:01.000Z',
      },
      { ...message('message-3', '继续'), control: true },
    ])

    await expect(store.deleteInstruction(session.id, 'message-2')).rejects.toThrow(
      'Only user messages can be deleted',
    )
    await expect(store.deleteInstruction(session.id, 'message-3')).rejects.toThrow(
      'Continuation markers cannot be deleted',
    )
    expect(store.session(session.id)?.messages).toHaveLength(3)
  })

  it('migrates an inline version-1 shard into an append-only transcript', async () => {
    const { store, dir, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    await store.addMessage(session.id, message('message-1', '内联消息'))
    await store.flush()

    const shardPath = join(dir, SESSIONS_DIR, shardFileName(session.id))
    const transcript = join(dir, SESSIONS_DIR, messagesFileName(session.id))
    const meta = JSON.parse(await readFile(shardPath, 'utf8'))
    await writeFile(
      shardPath,
      JSON.stringify({ ...meta, messages: [message('message-1', '内联消息')] }),
      'utf8',
    )
    await unlink(transcript)

    const reopened = new Store()
    await reopened.load()
    expect(reopened.session(session.id)?.messages.map((entry) => entry.id)).toEqual([
      'message-1',
    ])
    await reopened.addMessage(session.id, message('message-2', '追加消息'))
    await reopened.flush()

    const migrated = JSON.parse(await readFile(shardPath, 'utf8'))
    expect(migrated.messages).toBeUndefined()
    const lines = (await readFile(transcript, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[1]!).content).toBe('追加消息')
  })

  it('migrates the legacy single file once and keeps a backup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-shards-'))
    cleanups.push(root)
    userDataDir = join(root, 'user-data')
    const workspacePath = join(root, 'ws')
    await mkdir(userDataDir, { recursive: true })
    await writeFile(
      join(userDataDir, LEGACY_FILE),
      JSON.stringify({
        version: 2,
        settings: { shellMode: true, defaultApprovalMode: 'auto' },
        workspaces: [{ path: workspacePath, name: 'ws', runs: [], memory: [] }],
        sessions: [
          {
            id: 'legacy-session',
            title: '旧会话',
            workspacePath,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            messages: [message('message-1', '历史消息')],
          },
        ],
        scheduled: [],
        activeWorkspace: workspacePath,
        activeSession: 'legacy-session',
      }),
      'utf8',
    )

    const store = new Store()
    await store.load()
    await store.flush()

    expect(store.session('legacy-session')?.messages).toHaveLength(1)
    expect(await names(join(userDataDir, SESSIONS_DIR))).toContain(
      shardFileName('legacy-session'),
    )
    expect(await names(userDataDir)).toContain(`${LEGACY_FILE}.bak`)
    expect(store.searchSessions('历史消息')).toHaveLength(1)
  })
})

describe('phone tail reads', () => {
  // 手机端翻一页只需要转写文件尾部（实测一页落在末尾 3–10 MB），
  // 没加载过的会话不应该为了 25 条问答把 30–210 MB 的转写整个 readSessionSync 一遍：
  // 那是 0.85–2 s 的同步读盘 + parse + 清洗，Electron 主进程连其它手机请求一起被卡住。
  function turn(index: number, padding = ''): StoredMessage[] {
    const at = '2026-01-01T00:00:00.000Z'
    return [
      { ...message(`u${index}`, `第 ${index} 轮的问题`), createdAt: at },
      {
        id: `c${index}`,
        role: 'assistant',
        content: '',
        runId: `r${index}`,
        createdAt: at,
        toolCalls: [{ id: `call-${index}`, name: 'run_shell', arguments: '{}' }],
      } as unknown as StoredMessage,
      {
        id: `t${index}`,
        role: 'tool',
        content: `第 ${index} 轮的工具输出${padding}`,
        runId: `r${index}`,
        toolCallId: `call-${index}`,
        name: 'run_shell',
        createdAt: at,
      } as StoredMessage,
      { id: `a${index}`, role: 'assistant', content: `第 ${index} 轮的回答`, runId: `r${index}`, createdAt: at },
    ]
  }

  // 6 轮 × 400 KB 工具输出 ≈ 2.5 MB，比 2 MB 一块大：尾部窗口只是文件的一段。
  const bigTurn = (index: number) => turn(index, 'x'.repeat(400_000))

  // 最后一轮还没答完：正文之后的执行步骤要跟着首屏一起回来，不依赖整段转写。
  function pendingSteps(): StoredMessage[] {
    const at = '2026-01-01T00:00:01.000Z'
    return [
      {
        id: 'c7',
        role: 'assistant',
        content: '',
        runId: 'r7',
        createdAt: at,
        toolCalls: [{ id: 'call-7', name: 'run_shell', arguments: '{}' }],
      } as unknown as StoredMessage,
      {
        id: 't7',
        role: 'tool',
        content: '正在跑的最后一步',
        runId: 'r7',
        toolCallId: 'call-7',
        name: 'run_shell',
        createdAt: at,
      } as StoredMessage,
    ]
  }

  function phoneHost(store: Store): CompanionServer {
    return {
      options: {
        store,
        runner: {
          isRunning: () => false,
          pendingApprovalList: () => [],
          activeRun: () => null,
        },
      },
      phoneSafeMessages: (rows: StoredMessage[]) => rows,
    } as unknown as CompanionServer
  }

  it('serves a phone page from the transcript tail without hydrating the whole session', async () => {
    const { store, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    const all = [...[1, 2, 3, 4, 5, 6].flatMap(bigTurn), ...pendingSteps()]
    await store.addMessages(session.id, all)
    await store.flush()

    const reopened = new Store()
    await reopened.load()
    const head = reopened.sessionHead(session.id)
    expect(head?.messages).toEqual([])
    expect(head?.messageCount).toBe(all.length)

    // 尾部够一页就停：读到的窗口比全文小，但算出来的页与全文分页完全一致。
    const window = reopened.tailMessages(session.id, dialogueWindowWants(4))
    expect(window?.atStart).toBe(false)
    expect(window?.messages.length).toBeLessThan(all.length)
    const full = dialoguePage({ ...head!, messages: all }, undefined, 4)
    const tail = dialoguePage({ ...head!, messages: window!.messages }, undefined, 4)
    expect(tail.session.messages.map((row) => row.id)).toEqual(
      full.session.messages.map((row) => row.id),
    )

    // 一路「加载更早」直到窗口读到文件头，拿到的正文与全文分页一致。
    // 首屏还会带上最后一条正文之后的执行步骤，那些不是正文，比时间只看对话行。
    const dialogueIds = (rows: StoredMessage[]) =>
      rows.map((row) => row.id).filter((id) => /^[ua]\d/.test(id))
    const expected = dialogueIds(all)
    let before: string | undefined
    const collected: string[] = []
    for (let guard = 0; guard < 10; guard += 1) {
      const data = getSession(phoneHost(reopened), {
        sessionId: session.id,
        limit: 4,
        conversation: true,
        ...(before ? { before } : {}),
      })
      collected.unshift(...dialogueIds(data.session.messages))
      if (!data.hasMore) break
      before = data.session.messages[0]?.id
    }
    expect(collected).toEqual(expected)
  })

  it('serves the same first page and count as the hydrated path', async () => {
    const { store, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    const all = [...[1, 2, 3, 4, 5, 6].flatMap(bigTurn), ...pendingSteps()]
    await store.addMessages(session.id, all)
    await store.flush()

    const loaded = new Store()
    await loaded.load()
    const hydrated = getSession(phoneHost(loaded), {
      sessionId: session.id,
      limit: 4,
      conversation: true,
    })
    expect(hydrated.session.messages.map((row) => row.id)).toEqual([
      'u5',
      'a5',
      'u6',
      'a6',
      'c7',
      't7',
    ])

    const cold = new Store()
    await cold.load()
    const fromTail = getSession(phoneHost(cold), {
      sessionId: session.id,
      limit: 4,
      conversation: true,
    })
    expect(fromTail.session.messages.map((row) => row.id)).toEqual(
      hydrated.session.messages.map((row) => row.id),
    )
    expect(fromTail.hasMore).toBe(hydrated.hasMore)
    expect(fromTail.session.messageCount).toBe(hydrated.session.messageCount)
    expect(fromTail.session.todos).toEqual(hydrated.session.todos)
    expect(fromTail.session.queue).toEqual(hydrated.session.queue)
  })

  it('jumps to a search hit by streaming the transcript without hydrating it', async () => {
    const { store, workspacePath } = await setup()
    const session = await store.createSession(workspacePath)
    const all = [...[1, 2, 3, 4, 5, 6].flatMap(bigTurn), ...pendingSteps()]
    await store.addMessages(session.id, all)
    await store.flush()

    const loaded = new Store()
    await loaded.load()
    const hydrated = loaded.session(session.id)!
    const expected = dialoguePageAround(hydrated, 'u4', 4)

    // 未加载的会话：点一下搜索命中不能为了它把整份转写 hydrate 进主进程。
    const cold = new Store()
    await cold.load()
    expect(cold.bodyLoaded(session.id)).toBe(false)
    const head = cold.sessionHead(session.id)!
    const cursor = dialogueAroundStream('u4', 4)
    await cold.streamMessages(session.id, (message) => cursor.visit(message))
    const page = cursor.page(head)!
    expect(page.session.messages.map((row) => row.id)).toEqual(
      expected.session.messages.map((row) => row.id),
    )
    expect(page.hasMore).toBe(expected.hasMore)
    expect(page.hasNewer).toBe(expected.hasNewer)
    expect(page.anchorId).toBe(expected.anchorId)
    expect(page.processes).toEqual(expected.processes)
    expect(page.session.messageCount).toBe(expected.session.messageCount)
    expect(page.session.todos).toEqual(hydrated.todos)
    // 流式读盘不算「加载」：主进程仍然没把整份转写放进内存。
    expect(cold.bodyLoaded(session.id)).toBe(false)

    // 打开会话的首屏：从文件尾部倒着读一页，与整份会话分页一致。
    const tailCold = new Store()
    await tailCold.load()
    const tail = diskTailPage(tailCold, tailCold.sessionHead(session.id)!, 4, false)!
    const full = sessionPage(hydrated, undefined, 4)
    expect(tail.session.messages.map((row) => row.id)).toEqual(
      full.session.messages.map((row) => row.id),
    )
    expect(tail.hasMore).toBe(full.hasMore)
    expect(tail.session.messageCount).toBe(full.session.messageCount)
    expect(tailCold.bodyLoaded(session.id)).toBe(false)

    // 「加载更新消息」也流式往后读一页。
    const last = page.session.messages[page.session.messages.length - 1]!.id
    const newerCold = new Store()
    await newerCold.load()
    const newerCursor = dialogueAfterStream(last, 4)
    await newerCold.streamMessages(session.id, (message) => newerCursor.visit(message))
    const newer = newerCursor.page(newerCold.sessionHead(session.id)!)!
    const expectedNewer = dialoguePageAfter(hydrated, last, 4)
    expect(newer.session.messages.map((row) => row.id)).toEqual(
      expectedNewer.session.messages.map((row) => row.id),
    )
    expect(newer.hasNewer).toBe(expectedNewer.hasNewer)
    expect(newer.hasMore).toBe(expectedNewer.hasMore)
    expect(newerCold.bodyLoaded(session.id)).toBe(false)
  })

  it('walks the transcript backwards across chunk boundaries without splitting lines', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-tail-'))
    cleanups.push(root)
    const storage = new SessionStorage(root)
    await mkdir(storage.sessionsDir, { recursive: true })
    const rows = Array.from({ length: 40 }, (_, index) =>
      JSON.stringify({
        id: `m${index}`,
        role: 'user',
        // 多字节字符与足够长的行：跨块边界不能把一行或一个汉字切成两半。
        content: `第 ${index} 条：中文内容需要整行读出，再加一点英文 tail ${'x'.repeat(40)}`,
      }),
    )
    // 最后一行故意写半截：崩溃留下的半行要被丢掉，前面的消息仍然完整。
    await writeFile(storage.messagesPath('s1'), `${rows.join('\n')}\n{"id":"m40","role":"us`, 'utf8')

    for (const chunk of [7, 64, 256, 4096]) {
      const tail = storage.readMessagesTailSync<string>(
        's1',
        (raw) => (raw as { id: string }).id,
        (messages) => messages.length >= 3,
        chunk,
      )
      // 块大小不同，读到的窗口长短不同，但一定是文件末尾那一段、且没读到文件头。
      expect(tail?.messages.slice(-3)).toEqual(['m37', 'm38', 'm39'])
      expect(tail?.messages.length).toBeLessThan(40)
      expect(tail?.atStart).toBe(false)

      const whole = storage.readMessagesTailSync<string>(
        's1',
        (raw) => (raw as { id: string }).id,
        () => false,
        chunk,
      )
      expect(whole?.messages).toEqual(Array.from({ length: 40 }, (_, index) => `m${index}`))
      expect(whole?.atStart).toBe(true)
    }
  })
})

describe('writeJson skips unchanged files', () => {
  it('leaves the file alone when the serialized body is identical', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-write-skip-'))
    cleanups.push(root)
    const storage = new SessionStorage(root)
    const core = { version: 2, settings: { shellMode: true }, sessions: [] }

    await storage.writeCore(core)
    const first = await stat(storage.corePath)

    // A second save with the same bytes must not open or rename the file.
    await new Promise((resolve) => setTimeout(resolve, 20))
    await storage.writeCore({ ...core, sessions: [] })
    const second = await stat(storage.corePath)
    expect(second.mtimeMs).toBe(first.mtimeMs)
    expect(await names(root)).not.toContain(`${CORE_FILE}.tmp`)

    // A real change still lands on disk.
    await storage.writeCore({ ...core, activeSession: 'other' })
    const third = await stat(storage.corePath)
    expect(third.mtimeMs).not.toBe(first.mtimeMs)
    expect(await storage.readCore()).toMatchObject({ activeSession: 'other' })
  })
})

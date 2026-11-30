// 两个会话改同一个文件：撤销 A 不能冲掉 B 写的行。
//
// 这里不用推理，全部走真实的磁盘与真实的写入函数（writeTextFile / applyPatch），
// 会话只提供 messages 里的工具调用记录（写账本）。断言三件事：
//   1. 不同区块：A 撤销后 B 的行还在，而且没有退回整文件基线覆盖；
//   2. 同一区块：A 撤销拿不到唯一匹配，返回 merge 请求给模型，绝不静默覆盖；
//   3. 真并发写入：两次 apply_patch 交错执行，两处改动都在（路径锁生效）。
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { revertSessionFile } from '../src/main/changes'
import { applyPatch } from '../src/main/workspace/patch'
import { resolveExisting, withPathLock, writeTextFile } from '../src/main/workspace'
import type { CheckpointService } from '../src/main/checkpoints'
import type { Session, StoredMessage } from '../src/shared/types'

let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-multisession-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

interface Call {
  id: string
  name: string
  arguments: Record<string, unknown>
}

function assistant(id: string, call: Call): StoredMessage {
  return {
    id,
    role: 'assistant',
    content: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    runId: 'run-1',
    toolCalls: [call],
  }
}

function toolResult(id: string, toolCallId: string): StoredMessage {
  return {
    id,
    role: 'tool',
    content: 'ok',
    createdAt: '2026-01-01T00:00:01.000Z',
    runId: 'run-1',
    toolCallId,
  }
}

function sessionWith(sessionId: string, calls: Call[]): Session {
  const messages: StoredMessage[] = []
  for (const call of calls) {
    messages.push(assistant(`msg-${call.id}`, call), toolResult(`tool-${call.id}`, call.id))
  }
  return { id: sessionId, workspacePath: root, messages } as unknown as Session
}

/** 两个会话都从同一个基线开始（会话开始时文件内容相同）。 */
function fakeCheckpoints(baselineText: string): {
  service: CheckpointService
  revertPathsCalls: () => number
} {
  let wholeFileReverts = 0
  const service = {
    oldest: async () => ({ id: 'cp-1', complete: true }),
    readBaselineFile: async () => ({ found: true, content: baselineText }),
    revertPaths: async () => {
      wholeFileReverts += 1
      return { restored: 1, removed: 0 }
    },
  } as unknown as CheckpointService
  return { service, revertPathsCalls: () => wholeFileReverts }
}

function patchCall(id: string, path: string, oldText: string, newText: string): Call {
  return { id, name: 'apply_patch', arguments: { path, oldText, newText } }
}

async function read(rel: string): Promise<string> {
  return readFile(join(root, rel), 'utf8')
}

describe('两个会话改同一个文件的不同区块', () => {
  it('撤销 A 之后 B 写的行还在，且不走整文件基线覆盖', async () => {
    const initial = 'export const a = 1\nexport const b = 2\n'
    await writeFile(join(root, 'example.ts'), initial, 'utf8')

    // 真实落盘：A 在 a 上面加一行注释，B 在 b 后面加一行导出。
    const aCall = patchCall('a1', 'example.ts', 'export const a = 1', '// A 的注释\nexport const a = 1')
    const bCall = patchCall('b1', 'example.ts', 'export const b = 2', 'export const b = 2\nexport const c = 3')
    await applyPatch(root, aCall.arguments)
    await applyPatch(root, bCall.arguments)
    expect(await read('example.ts')).toContain('export const c = 3')

    const { service, revertPathsCalls } = fakeCheckpoints(initial)
    const sessionA = sessionWith('session-a', [aCall])
    const result = await revertSessionFile(sessionA, service, 'example.ts')

    expect(result.strategy).toBe('reverse-apply')
    expect(result.restored).toBe(true)
    // 关键断言：没有退回「用基线整文件盖回去」这条路。
    expect(revertPathsCalls()).toBe(0)
    const after = await read('example.ts')
    expect(after).toBe('export const a = 1\nexport const b = 2\nexport const c = 3\n')
    expect(after).not.toContain('A 的注释')
  })

  it('整文件 write_file 会话撤销时，只回退它自己改的那几行', async () => {
    const initial = 'alpha\nbeta\ngamma\n'
    await writeFile(join(root, 'doc.md'), initial, 'utf8')

    const writeCall: Call = {
      id: 'w1',
      name: 'write_file',
      arguments: { path: 'doc.md', content: 'alpha\nbeta changed by A\ngamma\n' },
    }
    await writeTextFile(root, 'doc.md', writeCall.arguments['content'] as string)
    const bCall = patchCall('b1', 'doc.md', 'gamma', 'gamma\ndelta from B')
    await applyPatch(root, bCall.arguments)

    const { service, revertPathsCalls } = fakeCheckpoints(initial)
    const result = await revertSessionFile(sessionWith('session-a', [writeCall]), service, 'doc.md')

    expect(result.strategy).toBe('reverse-apply')
    expect(revertPathsCalls()).toBe(0)
    expect(await read('doc.md')).toBe('alpha\nbeta\ngamma\ndelta from B\n')
  })

  it('CRLF 文件撤销后保持 CRLF 与结尾换行', async () => {
    const initial = 'alpha\r\nbeta\r\ngamma\r\n'
    await writeFile(join(root, 'crlf.md'), initial, 'utf8')

    const writeCall: Call = {
      id: 'w1',
      name: 'write_file',
      arguments: { path: 'crlf.md', content: 'alpha\r\nbeta changed by A\r\ngamma\r\n' },
    }
    await writeTextFile(root, 'crlf.md', writeCall.arguments['content'] as string)
    const bCall = patchCall('b1', 'crlf.md', 'gamma', 'gamma\ndelta from B')
    await applyPatch(root, bCall.arguments)

    const { service } = fakeCheckpoints(initial)
    const result = await revertSessionFile(sessionWith('session-a', [writeCall]), service, 'crlf.md')

    expect(result.strategy).toBe('reverse-apply')
    expect(await read('crlf.md')).toBe('alpha\r\nbeta\r\ngamma\r\ndelta from B\r\n')
  })
})

describe('两个会话改同一个文件的同一区块', () => {
  it('A 撤销时拿不到唯一匹配，返回合并请求而不是静默覆盖', async () => {
    const initial = 'export const a = 1\n'
    await writeFile(join(root, 'same.ts'), initial, 'utf8')

    const aCall = patchCall('a1', 'same.ts', 'export const a = 1', 'export const a = 2')
    const bCall = patchCall('b1', 'same.ts', 'export const a = 2', 'export const a = 3')
    await applyPatch(root, aCall.arguments)
    await applyPatch(root, bCall.arguments)

    const { service, revertPathsCalls } = fakeCheckpoints(initial)
    const result = await revertSessionFile(sessionWith('session-a', [aCall]), service, 'same.ts')

    expect(result).toMatchObject({ restored: false, strategy: 'none' })
    expect(result.merge?.reason).toBe('match')
    // 交模型的三份文本：会话开始时的、本会话想变成的、磁盘现在的。
    expect(result.merge?.baseline).toBe(initial)
    expect(result.merge?.expected).toBe('export const a = 2\n')
    expect(result.merge?.current).toBe('export const a = 3\n')
    // 没有发生任何写入，也没有退回整文件覆盖。
    expect(revertPathsCalls()).toBe(0)
    expect(await read('same.ts')).toBe('export const a = 3\n')
  })
})

describe('路径锁（同一进程内多个会话）', () => {
  it('真并发两次 apply_patch，两处改动都在', async () => {
    for (let round = 0; round < 20; round += 1) {
      const file = `concurrent-${round}.ts`
      await writeFile(join(root, file), 'line1\nline2\nline3\n', 'utf8')
      await Promise.all([
        applyPatch(root, { path: file, oldText: 'line1', newText: 'LINE1 from A' }),
        applyPatch(root, { path: file, oldText: 'line3', newText: 'LINE3 from B' }),
      ])
      const text = await read(file)
      expect(text, `round ${round}`).toContain('LINE1 from A')
      expect(text, `round ${round}`).toContain('LINE3 from B')
    }
  })

  it('applyPatch 的读→写整段在路径锁内，持锁期间它必须等待', async () => {
    await writeFile(join(root, 'locked.ts'), 'const x = 1\n', 'utf8')
    const target = await resolveExisting(root, 'locked.ts')
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const holding = withPathLock(target, async () => {
      await held
    })
    let finished = false
    const patching = applyPatch(root, {
      path: 'locked.ts',
      oldText: 'const x = 1',
      newText: 'const x = 2',
    }).then(() => {
      finished = true
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(finished).toBe(false)
    release()
    await holding
    await patching
    expect(finished).toBe(true)
    expect(await read('locked.ts')).toBe('const x = 2\n')
  })
})

// 变更审阅的账本盲区：shell 改过的文件不在写账本里，但仍然是这个会话改的。
// 以前 listSessionChanges 只按 artifacts 列文件，这类改动直接不显示。
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listSessionChanges, revertSessionFile } from '../src/main/changes'
import { pathTouchedByShell, shellTouchedPaths } from '../src/main/agent/write-ledger'
import type { CheckpointService } from '../src/main/checkpoints'
import type { Session, StoredMessage } from '../src/shared/types'

let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-change-review-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function assistant(id: string, calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>): StoredMessage {
  return {
    id,
    role: 'assistant',
    content: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    runId: 'run-1',
    toolCalls: calls,
  }
}

function toolResult(id: string, toolCallId: string, isError = false): StoredMessage {
  return {
    id,
    role: 'tool',
    content: isError ? 'failed' : 'ok',
    createdAt: '2026-01-01T00:00:01.000Z',
    runId: 'run-1',
    toolCallId,
    isError,
  }
}

function shellMessage(id: string, command: string): StoredMessage {
  return assistant(id, [{ id: `call-${id}`, name: 'run_shell', arguments: { command } }])
}

function sessionWith(messages: StoredMessage[]): Session {
  return { id: 'session-1', workspacePath: root, messages } as unknown as Session
}

function fakeCheckpoints(options: { complete?: boolean; content?: string | null } = {}): CheckpointService {
  const content = options.content === undefined ? 'old\n' : options.content
  return {
    oldest: async () => ({ id: 'cp-1', complete: options.complete ?? true }),
    readBaselineFile: async () => ({ found: content !== null, content }),
    revertPaths: async () => ({ restored: 1, removed: 0 }),
  } as unknown as CheckpointService
}

describe('shellTouchedPaths', () => {
  it('从命令行里抽出像路径的 token，并忽略选项与 URL', () => {
    const found = shellTouchedPaths([
      shellMessage('m1', "sed -i 's/a/b/' src/notes.md && curl https://example.com/x --output=out"),
    ])
    expect([...found]).toContain('src/notes.md')
    expect([...found].some((entry) => entry.includes('://'))).toBe(false)
    expect([...found].some((entry) => entry.startsWith('-'))).toBe(false)
  })

  it('命令只写文件名时也算命中', () => {
    const found = shellTouchedPaths([shellMessage('m1', 'node build.mjs')])
    expect(pathTouchedByShell(found, 'scripts/build.mjs')).toBe(true)
    expect(pathTouchedByShell(found, 'scripts/other.mjs')).toBe(false)
  })

  it('run_command 把路径放在 args 里时也要扫到', () => {
    const found = shellTouchedPaths([
      assistant('m1', [
        {
          id: 'c1',
          name: 'run_command',
          arguments: { command: 'python', args: ['scripts/tool.py', '--flag'] },
        },
      ]),
    ])
    expect(pathTouchedByShell(found, 'scripts/tool.py')).toBe(true)
  })
})

describe('listSessionChanges 的账本盲区', () => {
  it('只有 shell 改过的文件也要列出来，并标记 outsideLedger', async () => {
    await writeFile(join(root, 'notes.md'), 'a\n')
    const changes = await listSessionChanges(
      sessionWith([shellMessage('m1', "sed -i 's/a/b/' notes.md")]),
      fakeCheckpoints(),
    )
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      path: 'notes.md',
      status: 'modified',
      outsideLedger: true,
      canRevert: true,
    })
    expect(changes[0]!.note).toContain('整文件覆盖')
  })

  it('写账本里的文件同时被 shell 碰过时，同一条记录带标记', async () => {
    await writeFile(join(root, 'app.ts'), 'const a = 1\n')
    const messages: StoredMessage[] = [
      assistant('m1', [
        { id: 'w1', name: 'write_file', arguments: { path: 'app.ts', content: 'const a = 2\n' } },
      ]),
      toolResult('t1', 'w1'),
      shellMessage('m2', 'node -e "console.log(1)" >> app.ts'),
    ]
    const changes = await listSessionChanges(sessionWith(messages), fakeCheckpoints())
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({ path: 'app.ts', outsideLedger: true })
    expect(changes[0]!.note).toContain('整文件覆盖')
  })

  it('不存在的路径、目录、工作区外路径都不进列表', async () => {
    await writeFile(join(root, 'real.md'), 'x\n')
    const changes = await listSessionChanges(
      sessionWith([
        shellMessage(
          'm1',
          'cat missing.md src ../outside.md E:/somewhere/else.txt real.md',
        ),
      ]),
      fakeCheckpoints(),
    )
    expect(changes.map((change) => change.path)).toEqual(['real.md'])
  })

  it('没有基线回退点时盲区文件仍然列出，但不能撤销', async () => {
    await writeFile(join(root, 'notes.md'), 'a\n')
    const changes = await listSessionChanges(
      sessionWith([shellMessage('m1', "sed -i 's/a/b/' notes.md")]),
      null,
    )
    expect(changes[0]).toMatchObject({ outsideLedger: true, canRevert: false })
  })
})

describe('revertSessionFile 对盲区文件', () => {
  it('允许撤销但明确告知只能整文件覆盖', async () => {
    await writeFile(join(root, 'notes.md'), 'b\n')
    const result = await revertSessionFile(
      sessionWith([shellMessage('m1', "sed -i 's/a/b/' notes.md")]),
      fakeCheckpoints(),
      'notes.md',
    )
    expect(result).toMatchObject({ restored: true, strategy: 'whole-file' })
    expect(result.note).toContain('整文件覆盖')
  })

  it('会话完全没碰过的文件仍然拒绝', async () => {
    await writeFile(join(root, 'other.md'), 'b\n')
    await expect(
      revertSessionFile(sessionWith([shellMessage('m1', 'ls')]), fakeCheckpoints(), 'other.md'),
    ).rejects.toThrow('不是本次会话修改的产物')
  })
})

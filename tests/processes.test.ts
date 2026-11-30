import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseProcessEnv, PROCESS_LIMIT, ProcessManager } from '../src/main/agent/processes'

const roots: string[] = []
const managers: ProcessManager[] = []

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-proc-'))
  roots.push(root)
  return root
}

function manager(): ProcessManager {
  const created = new ProcessManager()
  managers.push(created)
  return created
}

const stayAlive = "console.log('ready at http://127.0.0.1:65535'); setInterval(() => {}, 1000)"

afterEach(async () => {
  await Promise.all(managers.splice(0).map((item) => item.stopAll()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('ProcessManager', () => {
  it('starts a long-lived process, reports readiness and reads its output', async () => {
    const root = await makeRoot()
    const processes = manager()
    const started = await processes.start(root, {
      command: 'node',
      args: ['-e', stayAlive],
      label: 'fake server',
      readyPattern: 'ready at',
      waitMs: 4_000,
    })
    expect(started.ok).toBe(true)
    expect(started.metadata?.['processId']).toBe('proc-1')
    expect(started.metadata?.['running']).toBe(true)
    expect(started.metadata?.['ready']).toBe(true)
    expect(started.output).toContain('ready at')

    const read = processes.read({ id: 'proc-1', tailLines: 10 })
    expect(read.ok).toBe(true)
    expect(read.output).toContain('ready at')
    expect(read.output).toContain('running')

    const stopped = await processes.stop({ id: 'proc-1' })
    expect(stopped.ok).toBe(true)
    expect(stopped.metadata?.['running']).toBe(false)
    expect(stopped.output).toContain('Stopped proc-1')
  }, 15_000)

  it('reports a one-shot command that exits immediately instead of pretending it is a server', async () => {
    const root = await makeRoot()
    const processes = manager()
    const started = await processes.start(root, {
      command: 'node',
      args: ['-e', "console.log('boom'); process.exit(1)"],
      waitMs: 3_000,
    })
    expect(started.ok).toBe(false)
    expect(started.error).toContain('exited immediately')
    expect(started.output).toContain('boom')
  })

  // 上限是 8 个并发进程（见 processes.ts 的 PROCESS_LIMIT）：循环到上限而不写死
  // 数字，这样调上限时这个测试不会假失败。实际 Node 进程加 tree-kill 清理在
  // Windows 上很慢，所以给足 60s。
  it('caps concurrent processes and stops the whole set', async () => {
    const root = await makeRoot()
    const processes = manager()
    for (let index = 0; index < PROCESS_LIMIT; index += 1) {
      const started = await processes.start(root, {
        command: 'node',
        args: ['-e', stayAlive],
        readyPattern: 'ready at',
        waitMs: 4_000,
      })
      expect(started.ok).toBe(true)
    }
    await expect(
      processes.start(root, {
        command: 'node',
        args: ['-e', stayAlive],
        waitMs: 200,
      }),
    ).rejects.toThrow(new RegExp(`max ${PROCESS_LIMIT}`))
    await processes.stopAll()
    expect(processes.list().output).toContain('No long-lived processes')
  }, 60_000)

  it('rejects a working directory outside the workspace', async () => {
    const root = await makeRoot()
    const processes = manager()
    await expect(
      processes.start(root, { command: 'node', args: ['-e', 'setInterval(()=>{},1000)'], cwd: '..' }),
    ).rejects.toThrow()
  })

  it('rejects a non-localhost readiness URL', async () => {
    const root = await makeRoot()
    const processes = manager()
    await expect(
      processes.start(root, {
        command: 'node',
        args: ['-e', stayAlive],
        readyUrl: 'https://example.com/health',
      }),
    ).rejects.toThrow(/localhost/)
  })

  it('passes extra environment variables and never forwards PILOT_API_KEY', async () => {
    const root = await makeRoot()
    const processes = manager()
    const previous = process.env['PILOT_API_KEY']
    process.env['PILOT_API_KEY'] = 'should-not-leak'
    try {
      const started = await processes.start(root, {
        command: 'node',
        args: [
          '-e',
          "console.log('FLAG=' + (process.env.PILOT_TEST_FLAG ?? 'missing')); console.log('KEY=' + (process.env.PILOT_API_KEY ?? 'missing')); setInterval(() => {}, 1000)",
        ],
        env: { PILOT_TEST_FLAG: 'on', PILOT_API_KEY: 'explicit-leak' },
        // Wait for the second line, not the first: `readyPattern` matches the
        // output collected so far, so matching FLAG=on returned before KEY= was
        // printed and the assertion below raced under a full parallel suite.
        readyPattern: 'KEY=\\S+',
        waitMs: 4_000,
      })
      expect(started.ok).toBe(true)
      expect(started.output).toContain('FLAG=on')
      expect(started.output).toContain('KEY=missing')
      await processes.stopAll()
    } finally {
      if (previous === undefined) delete process.env['PILOT_API_KEY']
      else process.env['PILOT_API_KEY'] = previous
    }
  }, 15_000)

  /**
   * 生命周期归属：进程记在启动它的会话名下，但别的会话不能读/关它，run 结束后
   * 也不被清掉（以前 per-run 管理器就会在这里消失）。
   */
  it('scopes reads and stops to the owning session and survives a finished run', async () => {
    const root = await makeRoot()
    let changes = 0
    const processes = new ProcessManager(() => {
      changes += 1
    })
    managers.push(processes)
    const started = await processes.start(
      root,
      { command: 'node', args: ['-e', stayAlive], label: 'watcher', readyPattern: 'ready at', waitMs: 4_000 },
      {},
      { sessionId: 'session-a', runId: 'run-1' },
    )
    expect(started.ok).toBe(true)

    // 摘要能回答「这条会话还在跑什么」，这是进程条的数据源。
    const mine = processes.summaries('session-a')
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ processId: 'proc-1', label: 'watcher', sessionId: 'session-a' })
    expect(processes.summaries('session-b')).toEqual([])

    // 别的会话既读不到也关不了：否则一个会话能杀掉另一个会话的服务。
    expect(() => processes.read({ id: 'proc-1' }, 'session-b')).toThrow(/another session/)
    await expect(processes.stop({ id: 'proc-1' }, 'session-b')).rejects.toThrow(/another session/)
    expect(processes.read({ id: 'proc-1' }, 'session-a').ok).toBe(true)

    // 启动与关闭都要通知界面（process.changed 的唯一来源）。
    expect(changes).toBeGreaterThan(0)
    const stopped = await processes.stop({ id: 'proc-1' }, 'session-a')
    expect(stopped.ok).toBe(true)
    expect(processes.summaries()).toEqual([])

    await processes.stopAll()
  }, 15_000)

  /**
   * 退出兜底：`process.on('exit')` 里不能等 Promise，只能同步终止根进程。这条
   * 路径挡的是 `app.exit()` / 未捕获异常那种来不及走 `before-quit` 的退出。
   */
  it('kills root processes synchronously when Pilot exits without waiting', async () => {
    const root = await makeRoot()
    const processes = manager()
    const started = await processes.start(root, {
      command: 'node',
      args: ['-e', stayAlive],
      readyPattern: 'ready at',
      waitMs: 4_000,
    })
    expect(started.ok).toBe(true)

    processes.killNow()
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      if (processes.summaries().length === 0) break
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 100))
    }
    expect(processes.summaries()).toEqual([])
    // 已经进入退出流程：不再接受新进程。
    await expect(
      processes.start(root, { command: 'node', args: ['-e', stayAlive], waitMs: 100 }),
    ).rejects.toThrow(/shutting down/)
  }, 20_000)

  it('validates environment variable names and values', () => {    expect(parseProcessEnv({ A: '1', B: 2 })).toEqual({ A: '1', B: '2' })
    expect(() => parseProcessEnv({ 'bad-name': 'x' })).toThrow(/Invalid environment variable name/)
    expect(() => parseProcessEnv({ A: 'line\nbreak' })).toThrow(/control characters/)
    expect(() => parseProcessEnv(['A'])).toThrow(/object of string values/)
    const tooMany: Record<string, string> = {}
    for (let index = 0; index < 65; index += 1) tooMany[`K${index}`] = 'x'
    expect(() => parseProcessEnv(tooMany)).toThrow(/at most 64/)
  })
})

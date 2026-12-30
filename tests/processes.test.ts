import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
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

/** 在 127.0.0.1 上占住一个端口（port 0 表示由系统分配），返回实际端口与关闭器。 */
async function bindPort(port: number): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer()
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen({ port, host: '127.0.0.1' }, () => resolvePromise())
  })
  const address = server.address()
  const bound = typeof address === 'object' && address ? address.port : port
  return {
    port: bound,
    close: () => new Promise<void>((resolvePromise) => server.close(() => resolvePromise())),
  }
}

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

  it('returns the output tail for the details panel, without touching the process', async () => {
    const root = await makeRoot()
    const processes = manager()
    const chatty = [
      "for (let i = 0; i < 40; i += 1) console.log('line ' + i)",
      "console.log('ready at http://127.0.0.1:65535')",
      'setInterval(() => {}, 1000)',
    ].join('; ')
    await processes.start(root, {
      command: 'node',
      args: ['-e', chatty],
      label: 'chatty',
      readyPattern: 'ready at',
      waitMs: 4_000,
    })

    const detail = processes.outputOf('proc-1', 3)
    // 行数有个 20 行的下限：只要 3 行会把报错之前的上下文剥掉，所以界面要
    // 3 行也只能拿到最后 20 行。
    expect(detail.processId).toBe('proc-1')
    expect(detail.running).toBe(true)
    expect(detail.lineCount).toBe(20)
    expect(detail.totalLines).toBeGreaterThan(detail.lineCount)
    expect(detail.truncated).toBe(true)
    expect(detail.output.split('\n')).toHaveLength(detail.lineCount)
    // 取的是尾巴不是开头：最后一批日志里必须包含就绪行。
    expect(detail.output).toContain('ready at')
    expect(detail.output).not.toContain('line 0\n')
    expect(detail.ready).toBe(true)
    expect(typeof detail.startedAt).toBe('string')

    // 要得比下限多时，tailLines 说了算。
    const wider = processes.outputOf('proc-1', 25)
    expect(wider.lineCount).toBe(25)

    // 读详情是只读的：进程仍在跑，关闭它仍然是同一个动作。
    expect(processes.summaries()).toHaveLength(1)
    expect(() => processes.outputOf('proc-404')).toThrow()
    await processes.stop({ id: 'proc-1' })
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
    // 报错必须够用来做决定：只给 id 时调用方只能再花一次 list_processes
    // 往返去查哪个该关（运行周报里这条是排第二的重复信号）。
    await expect(
      processes.start(root, {
        command: 'node',
        args: ['-e', stayAlive],
        waitMs: 200,
      }),
    ).rejects.toThrow(/The oldest is proc-\d+.*stopped with stop_process id "proc-\d+"/)
    await processes.stopAll()
    expect(processes.list().output).toContain('No long-lived processes')
  }, 60_000)

  // 长驻进程与一次性命令同一执行范围：位置不限，只拒不存在的目录。
  it('rejects a working directory that does not exist', async () => {
    const root = await makeRoot()
    const processes = manager()
    await expect(
      processes.start(root, { command: 'node', args: ['-e', 'setInterval(()=>{},1000)'], cwd: 'no-such-dir' }),
    ).rejects.toThrow(/does not exist/)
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
   * 会话结束回收：会话被删时它启动的长驻进程要一起结束，否则会话没了、端口还
   * 被占着，进程条按会话过滤后再也关不掉它。回收只限该会话，别的会话不受伤，
   * 而且回收过的管理器还能继续起新进程（不进入退出态）。
   */
  it('reaps only the finished session\'s processes and stays usable afterwards', async () => {
    const root = await makeRoot()
    const processes = manager()
    const first = await processes.start(
      root,
      { command: 'node', args: ['-e', stayAlive], label: 'server-a', readyPattern: 'ready at', waitMs: 4_000 },
      {},
      { sessionId: 'session-a', runId: 'run-1' },
    )
    const second = await processes.start(
      root,
      { command: 'node', args: ['-e', stayAlive], label: 'server-b', readyPattern: 'ready at', waitMs: 4_000 },
      {},
      { sessionId: 'session-b', runId: 'run-2' },
    )
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)

    expect(await processes.stopSession('session-a')).toBe(1)
    expect(processes.summaries('session-a')).toEqual([])
    // 另一个会话的进程不能被连带杀掉：否则删一个会话会停掉别人的开发服务器。
    expect(processes.summaries('session-b')).toHaveLength(1)
    // 没有可回收的进程时返回 0，调用方据此不刷界面。
    expect(await processes.stopSession('session-a')).toBe(0)

    // 回收不是退出：同一个管理器还能继续起进程。
    const third = await processes.start(
      root,
      { command: 'node', args: ['-e', stayAlive], readyPattern: 'ready at', waitMs: 4_000 },
      {},
      { sessionId: 'session-a', runId: 'run-3' },
    )
    expect(third.ok).toBe(true)
  }, 25_000)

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

  /**
   * 端口预检：探活只看 HTTP 有没有响应，不核对响应来自谁。9333 被上一会话残留的
   * 无头 Edge 占着时，新拉起的可见 Edge 起不来却被报 ready，模型随后驱动的都是
   * 无头实例（会话 ddc8c7cf / run 33fbe4b7）。端口已被监听时拉起前就拒绝。
   */
  it('refuses a probe port that already has a listener instead of reporting ready from it', async () => {
    const root = await makeRoot()
    const processes = manager()
    const listener = await bindPort(0)
    try {
      await expect(
        processes.start(root, { command: 'node', args: ['-e', stayAlive], port: listener.port, waitMs: 500 }),
      ).rejects.toThrow(new RegExp(`Port ${listener.port} already has a listener`))
      await expect(
        processes.start(root, {
          command: 'node',
          args: ['-e', stayAlive],
          readyUrl: `http://127.0.0.1:${listener.port}/`,
          waitMs: 500,
        }),
      ).rejects.toThrow(/already has a listener/)
      // 拒绝发生在 spawn 之前：既没有起子进程，也没有留下 proc 记录。
      expect(processes.summaries()).toEqual([])
    } finally {
      await listener.close()
    }
  })

  it('starts normally when the probe port is free and reports ready from the new child', async () => {
    const root = await makeRoot()
    const processes = manager()
    const slot = await bindPort(0)
    const free = slot.port
    await slot.close()
    const started = await processes.start(root, {
      command: 'node',
      args: [
        '-e',
        `require('node:http').createServer((request, response) => response.end('ok')).listen(${free}, '127.0.0.1')`,
      ],
      port: free,
      waitMs: 6_000,
    })
    expect(started.ok).toBe(true)
    expect(started.metadata?.['ready']).toBe(true)
    await processes.stopAll()
  }, 15_000)

  it('validates environment variable names and values', () => {    expect(parseProcessEnv({ A: '1', B: 2 })).toEqual({ A: '1', B: '2' })
    expect(() => parseProcessEnv({ 'bad-name': 'x' })).toThrow(/Invalid environment variable name/)
    expect(() => parseProcessEnv({ A: 'line\nbreak' })).toThrow(/control characters/)
    expect(() => parseProcessEnv(['A'])).toThrow(/object of string values/)
    const tooMany: Record<string, string> = {}
    for (let index = 0; index < 65; index += 1) tooMany[`K${index}`] = 'x'
    expect(() => parseProcessEnv(tooMany)).toThrow(/at most 64/)
  })
})

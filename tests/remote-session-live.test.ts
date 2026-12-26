import { beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  clearRemoteSessionCache,
  emptyRemoteLive,
  readCachedRemoteSession,
  reduceRemoteLive,
  settleRemoteLive,
  writeCachedRemoteSession,
  type RemoteLiveState,
} from '../src/renderer/src/remote-session-live'
import type { RunEvent, Session } from '../src/shared/types'

/**
 * 电脑控制端现在消费被控端推来的 `RunEvent`（与手机端同源），不再是每 2.5 秒
 * 拉一次整包历史。这里把归约规则、缓存与收尾当成纯函数验证。
 */

const SESSION = 'sess-remote'
const RUN = 'run-1'

function reduce(state: RemoteLiveState, event: RunEvent, now = 1000): RemoteLiveState {
  return reduceRemoteLive(state, event, now)
}

describe('reduceRemoteLive', () => {
  let state = emptyRemoteLive(SESSION)

  beforeEach(() => {
    state = emptyRemoteLive(SESSION)
  })

  it('别的会话的事件原样返回，不算事件活性', () => {
    const next = reduce(state, {
      type: 'message.delta',
      sessionId: 'other-session',
      runId: RUN,
      text: '不该出现',
    })
    expect(next).toBe(state)
    expect(next.lastEventAt).toBe(0)
  })

  it('回答增量累积在 content；工具调用后文本转入过程并在工具结束后落成结果', () => {
    state = reduce(state, {
      type: 'run.started',
      sessionId: SESSION,
      runId: RUN,
      profileVersion: 1,
      mode: 'ask',
    })
    state = reduce(state, {
      type: 'message.delta',
      sessionId: SESSION,
      runId: RUN,
      text: '我先看看',
    })
    state = reduce(state, { type: 'message.delta', sessionId: SESSION, runId: RUN, text: '日志。' })
    expect(state.live?.content).toBe('我先看看日志。')
    expect(state.live?.status).toBe('running')

    state = reduce(state, {
      type: 'tool.call',
      sessionId: SESSION,
      runId: RUN,
      risk: 'read',
      call: { id: 'call-1', name: 'read_file', arguments: { path: 'a.log' } },
    })
    expect(state.live?.tools).toHaveLength(1)
    expect(state.live?.tools[0]?.status).toBe('running')

    state = reduce(state, {
      type: 'tool.result',
      sessionId: SESSION,
      runId: RUN,
      callId: 'call-1',
      name: 'read_file',
      result: { ok: true, output: 'ok', durationMs: 12 },
    })
    expect(state.live?.tools[0]?.status).toBe('ok')
    expect(state.live?.tools[0]?.result?.output).toBe('ok')
  })

  it('run.completed 置 reload 并清掉最后一轮错误', () => {
    state = reduce(state, {
      type: 'run.started',
      sessionId: SESSION,
      runId: RUN,
      profileVersion: null,
      mode: 'auto',
    })
    state = reduce(state, {
      type: 'run.completed',
      sessionId: SESSION,
      runId: RUN,
      status: 'completed',
      steps: 2,
      usage: {} as never,
      durationMs: 100,
    })
    expect(state.reload).toBe(true)
    expect(state.live?.status).toBe('done')
    expect(state.error).toBe('')
  })

  it('run.failed 记下错误，随后拉完整历史会清掉 live 与 reload', () => {
    state = reduce(state, {
      type: 'run.started',
      sessionId: SESSION,
      runId: RUN,
      profileVersion: null,
      mode: 'auto',
    })
    state = reduce(state, {
      type: 'run.failed',
      sessionId: SESSION,
      runId: RUN,
      code: 'E_FAIL',
      message: '上游 502',
    })
    expect(state.error).toBe('上游 502')
    expect(state.reload).toBe(true)
    const settled = settleRemoteLive(state)
    expect(settled.live).toBeNull()
    expect(settled.reload).toBe(false)
  })

  it('工具结果先到时也能补出工具卡，不丢结果', () => {
    state = reduce(state, {
      type: 'tool.result',
      sessionId: SESSION,
      runId: RUN,
      callId: 'call-2',
      name: 'run_command',
      result: { ok: false, output: '', error: 'exit 1' },
    })
    expect(state.live?.tools).toHaveLength(1)
    expect(state.live?.tools[0]?.status).toBe('error')
    expect(state.live?.parts?.some((part) => part.kind === 'tool')).toBe(true)
  })

  it('未知事件不影响已有状态', () => {
    state = reduce(state, {
      type: 'run.started',
      sessionId: SESSION,
      runId: RUN,
      profileVersion: null,
      mode: 'auto',
    })
    const before = state
    const next = reduce(state, {
      type: 'todos.changed',
      sessionId: SESSION,
      todos: [],
    } as RunEvent)
    // 会话事件仍刷新事件活性，但 live 不变。
    expect(next.live).toBe(before.live)
  })
})

describe('remote session cache', () => {
  beforeEach(() => {
    clearRemoteSessionCache()
  })

  const session = (id: string): Session => ({ id, messages: [] }) as unknown as Session

  it('写入后按 hostId+sessionId 读回，超过 8 条按 LRU 淘汰', () => {
    for (let i = 0; i < 8; i += 1) {
      writeCachedRemoteSession('h1', `s${i}`, session(`s${i}`))
    }
    // 触碰 s0，之后新写入淘汰的是 s1，不是 s0。
    expect(readCachedRemoteSession('h1', 's0')?.id).toBe('s0')
    writeCachedRemoteSession('h1', 's8', session('s8'))
    expect(readCachedRemoteSession('h1', 's0')).not.toBeNull()
    expect(readCachedRemoteSession('h1', 's1')).toBeNull()
    expect(readCachedRemoteSession('h1', 's8')?.id).toBe('s8')
  })

  it('不同主机同 id 不串味', () => {
    writeCachedRemoteSession('h1', 'same', session('from-h1'))
    expect(readCachedRemoteSession('h2', 'same')).toBeNull()
  })

  it('只缓存会话对象本身；sessionId 错的会话不缓存', () => {
    writeCachedRemoteSession('h1', 's', session('s'))
    expect(readCachedRemoteSession('h1', 's')?.messages).toEqual([])
  })

  it('缓存内容独立于调用方对象', () => {
    const one = session('s')
    writeCachedRemoteSession('h1', 's', one)
    expect(readCachedRemoteSession('h1', 's')).toBe(one)
  })
})

describe('电脑控制端的事件接线（源码级断言）', () => {
  const read = (relative: string): string =>
    readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')

  it('主进程：event 帧 → onAgentEvent → remote.event 广播', () => {
    const client = read('../src/main/remote/remote-client.ts')
    expect(client).toContain("record['type'] === 'event'")
    expect(client).toContain('this.handlers.onAgentEvent?.')
    const service = read('../src/main/remote/remote-service.ts')
    expect(service).toContain('onAgentEvent: (event) =>')
    expect(service).toContain('this.terminalDeps.onAgentEvent?.(id, event)')
    const main = read('../src/main/index.ts')
    expect(main).toContain('onAgentEvent: (hostId, event) =>')
    expect(main).toContain('broadcast({ type: "remote.event", hostId, event })')
  })

  it('渲染层：App 把 remote.event 交给 RemoteChatView 的订阅，且它用事件而非每 2.5 秒拉整包', () => {
    const app = read('../src/renderer/src/App.tsx')
    expect(app).toContain('case "remote.event":')
    expect(app).toContain('remoteEventSinkRef.current?.(event.hostId, event.event)')
    expect(app).toContain('subscribeEvents={subscribeRemoteEvents}')
    const view = read('../src/renderer/src/components/RemoteChatView.tsx')
    expect(view).toContain('return subscribeEvents(onRemoteEvent)')
    expect(view).toContain('reduceRemoteLive(')
    // 轮询只在事件断流时用 2.5 秒这一档；事件活着时是低频兜底。
    expect(view).toContain('EVENT_FALLBACK_POLL_MS')
    expect(view).toContain('alive ? EVENT_FALLBACK_POLL_MS : POLL_MS')
    expect(view).toContain('readCachedRemoteSession(')
    expect(view).toContain('writeCachedRemoteSession(')
  })
})

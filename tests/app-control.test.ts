import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'

// 导入链里 tools → screen → e2e/screenshots 会真实拉进 electron。CI 的 Linux runner
// 不下载 Electron 二进制（postinstall 被批准策略拦着），载入即抛「Electron failed to
// install correctly」。这些用例只走 CDP 与工具分派，不启动 Electron，所以把它换成桩，
// 让同一个用例在本地和 CI 上测同一条代码路径。
vi.mock('electron', () => ({
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) }),
    createFromBuffer: () => ({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) }),
  },
  desktopCapturer: { getSources: async () => [] },
  app: { getVersion: () => '0.0.0-test', isPackaged: false, getPath: () => tmpdir() },
}))
import {
  describeDevToolsElsewhere,
  listAppTargets,
  normalizePort,
  pickTarget,
  runAppAction,
  RiskBlockedError,
  type AppTarget,
} from '../src/main/agent/app-control'
import { clearRiskCooldown, type RiskSnapshot } from '../src/main/browser/risk-signal'
import {
  APP_CONTROL,
  APP_TARGETS,
  executePilotTool,
  LIST_WINDOWS,
  pilotTools,
  START_PROCESS,
  type ToolHost,
} from '../src/main/agent/tools'

const targets: AppTarget[] = [
  {
    id: 'page-1',
    title: 'Pilot',
    url: 'file:///app/index.html',
    type: 'page',
    webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/1',
  },
  {
    id: 'worker-1',
    title: 'worker',
    url: 'worker.js',
    type: 'worker',
    webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/worker/1',
  },
]

describe('describeDevToolsElsewhere', () => {
  it('names the port that actually answers instead of leaving the caller to guess', () => {
    const sentence = describeDevToolsElsewhere(9333, [
      { port: 9222, titles: ['Pilot Dev'] },
      { port: 9333, titles: [] },
    ])
    expect(sentence).toContain('DevTools is answering on: 9222 (Pilot Dev)')
    expect(sentence).toContain('Pass that port instead of scanning again')
  })

  it('separates "port silent" from "port answers but has no page yet"', () => {
    expect(describeDevToolsElsewhere(9210, [{ port: 9210, titles: [] }])).toContain(
      'answers but has no page target yet',
    )
  })

  it('falls back to naming the scanned range when nothing answers at all', () => {
    const sentence = describeDevToolsElsewhere(1, [])
    expect(sentence).toMatch(/No DevTools endpoint on the scanned ports \(\d+-\d+\)/)
    expect(sentence).toContain('PILOT_DEBUG_PORT')
  })

  it('is wired into the failed /json/list so one step is enough', async () => {
    // 所有端口都不应答时才走「扫描」分支；把 fetch 打死，避免真的连本机端口。
    const original = globalThis.fetch
    globalThis.fetch = (() => Promise.reject(new Error('ECONNREFUSED'))) as typeof fetch
    try {
      await expect(listAppTargets(9333)).rejects.toThrow(/scanned ports \(\d+-\d+\)/)
    } finally {
      globalThis.fetch = original
    }
  })
})

describe('normalizePort', () => {
  it('defaults and validates the debugging port', () => {
    expect(normalizePort(undefined)).toBe(9222)
    expect(normalizePort(9333)).toBe(9333)
    expect(() => normalizePort(0)).toThrow(/between 1 and 65535/)
    expect(() => normalizePort('abc')).toThrow(/between 1 and 65535/)
  })
})

describe('pickTarget', () => {
  it('prefers pages, matches ids and titles, and reports what exists', () => {
    expect(pickTarget(targets, {})).toMatchObject({ id: 'page-1' })
    expect(pickTarget(targets, { targetId: 'worker-1' })).toMatchObject({ id: 'worker-1' })
    expect(pickTarget(targets, { targetTitle: 'pil' })).toMatchObject({ id: 'page-1' })
    expect(pickTarget(targets, { targetUrl: 'index.html' })).toMatchObject({ id: 'page-1' })
    expect(() => pickTarget(targets, { targetTitle: 'missing' })).toThrow(/Available targets/)
    expect(() => pickTarget([], {})).toThrow(/no page targets/i)
  })
})

class FakeCdp {
  private server: Server | null = null
  private sockets = new Set<WebSocket>()
  port = 0
  received: Array<Record<string, unknown>> = []
  receivedAt: number[] = []
  /** 风控巡检时回放的页面快照；null 表示页面一切正常。 */
  risk: RiskSnapshot | null = null

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      if (request.url === '/json/list') {
        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify([
            {
              id: 'page-1',
              title: 'Fake App',
              url: 'http://localhost:3000/',
              type: 'page',
              webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/devtools/page/1`,
            },
          ]),
        )
        return
      }
      response.statusCode = 404
      response.end()
    })
    const wss = new WebSocketServer({ server: this.server })
    wss.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString()) as Record<string, unknown>
        this.received.push(message)
        this.receivedAt.push(Date.now())
        const id = message['id'] as number
        const method = String(message['method'] ?? '')
        const params = (message['params'] ?? {}) as Record<string, unknown>
        const reply = (result: unknown): void => {
          socket.send(JSON.stringify({ id, result }))
        }
        if (method === 'Runtime.evaluate') {
          const expression = String(params['expression'] ?? '')
          // 风控巡检（riskProbeExpression）先于其他分支：它的表达式里也有
          // document.title 和 getBoundingClientRect，先匹配会让巡检拿到错的返回值。
          if (expression.includes('passwordInput') && expression.includes('frames')) {
            reply({ result: { value: this.risk } })
            return
          }
          if (params['returnByValue'] === false) {
            reply({ result: { objectId: 'node-1' } })
          } else if (expression.includes('.click()')) {
            reply({ result: { value: { ok: true, tag: 'BUTTON', text: 'Save' } } })
          } else if (expression.includes('getBoundingClientRect')) {
            if (expression.includes('button.hidden')) {
              reply({
                result: { value: { ok: false, reason: 'element has no box (hidden or zero size)' } },
              })
            } else {
              reply({
                result: {
                  value: {
                    ok: true,
                    x: 12,
                    y: 34,
                    rect: { left: 2, top: 24, width: 20, height: 20 },
                    viewport: { width: 800, height: 600 },
                    tag: 'BUTTON',
                    text: 'Save',
                  },
                },
              })
            }
          } else if (expression.includes('elementFromPoint')) {
            reply({ result: { value: true } })
          } else if (expression.includes('el.files')) {
            reply({ result: { value: { count: 1, names: ['cover.png'] } } })
          } else if (expression.includes('el.type ||')) {
            const fileInput = expression.includes('input[type=file]')
            reply({
              result: {
                value: fileInput
                  ? { ok: true, tag: 'INPUT', type: 'file', accept: 'image/png', multiple: false }
                  : { ok: true, tag: 'DIV', type: '', accept: '', multiple: false },
              },
            })
          } else if (expression.includes('el.focus()')) {
            reply({ result: { value: { ok: true, tag: 'INPUT', type: 'text' } } })
          } else if (expression.includes('el.value.slice')) {
            reply({ result: { value: { value: 'hello' } } })
          } else if (expression.includes('document.title')) {
            reply({ result: { value: 'Fake App' } })
          } else if (expression.startsWith('!!(')) {
            reply({ result: { value: true } })
          } else {
            reply({ result: { value: null } })
          }
          return
        }
        if (method === 'Runtime.enable') {
          reply({})
          socket.send(
            JSON.stringify({
              method: 'Runtime.consoleAPICalled',
              params: { type: 'log', args: [{ type: 'string', value: 'boot ok' }] },
            }),
          )
          return
        }
        if (method === 'Log.enable') {
          reply({})
          return
        }
        if (method === 'Page.captureScreenshot') {
          reply({ data: Buffer.from('fake-jpeg').toString('base64') })
          return
        }
        if (method === 'Page.getLayoutMetrics') {
          reply({ cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } })
          return
        }
        if (method === 'Input.insertText' || method === 'Input.dispatchKeyEvent') {
          reply({})
          return
        }
        reply({})
      })
    })
    await new Promise<void>((resolve) => {
      this.server?.listen(0, '127.0.0.1', () => {
        const address = this.server?.address()
        this.port = typeof address === 'object' && address ? address.port : 0
        resolve()
      })
    })
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.terminate()
    await new Promise<void>((resolve) => {
      this.server?.close(() => resolve())
    })
  }
}

const fake = new FakeCdp()
const dirs: string[] = []

beforeAll(async () => {
  await fake.start()
})

beforeEach(() => {
  fake.received.length = 0
  fake.receivedAt.length = 0
  fake.risk = null
  clearRiskCooldown(fake.port)
})

afterAll(async () => {
  await fake.stop()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function saveDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-app-control-'))
  dirs.push(dir)
  return dir
}

describe('runAppAction against a fake DevTools endpoint', () => {
  it('lists targets over the HTTP endpoint', async () => {
    const found = await listAppTargets(fake.port)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ id: 'page-1', title: 'Fake App', type: 'page' })
  })

  it('evaluates JavaScript and returns the value', async () => {
    const outcome = await runAppAction({
      action: 'evaluate',
      port: fake.port,
      expression: 'document.title',
      saveDir: await saveDir(),
    })
    expect(outcome.output).toBe('Fake App')
    expect(outcome.metadata['targetId']).toBe('page-1')
  })

  it('clicks a selector and reports the element', async () => {
    const outcome = await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.primary',
      mode: 'dom',
      saveDir: await saveDir(),
    })
    expect(outcome.output).toContain('BUTTON')
    const evaluate = fake.received.find(
      (message) =>
        message['method'] === 'Runtime.evaluate' &&
        String((message['params'] as Record<string, unknown>)['expression']).includes('.click()'),
    )
    expect(JSON.stringify(evaluate)).toContain('button.primary')
  })

  it('types into a selector through Input.insertText', async () => {
    const outcome = await runAppAction({
      action: 'type',
      port: fake.port,
      selector: 'input[name=title]',
      text: 'hello',
      clear: true,
      saveDir: await saveDir(),
    })
    expect(outcome.output).toContain('Typed 5 characters')
    expect(outcome.output).toContain('hello')
    expect(fake.received.some((message) => message['method'] === 'Input.insertText')).toBe(true)
    // 本地目标默认不拟人化，一次到位；否则验证 UI 会多等好几百毫秒。
    expect(outcome.metadata['humanized']).toBe(false)
    expect(
      fake.received.filter((message) => message['method'] === 'Input.insertText'),
    ).toHaveLength(1)
  })

  it('walks a curved mouse path and holds the button down when humanized', async () => {
    const outcome = await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.primary',
      mode: 'pointer',
      humanize: true,
      seed: 7,
      saveDir: await saveDir(),
    })
    expect(outcome.output).toMatch(/humanized: \d+ move\(s\), \d+ms hold/)
    expect(outcome.metadata['humanized']).toBe(true)
    const moves = fake.received.filter(
      (message) =>
        message['method'] === 'Input.dispatchMouseEvent' &&
        (message['params'] as Record<string, unknown>)['type'] === 'mouseMoved',
    )
    expect(moves.length).toBeGreaterThanOrEqual(8)
    // 轨迹终点必须就是按下点，否则点击会落在别处。
    const pressed = fake.received.find(
      (message) =>
        message['method'] === 'Input.dispatchMouseEvent' &&
        (message['params'] as Record<string, unknown>)['type'] === 'mousePressed',
    )
    const lastMove = moves[moves.length - 1]
    const pressPoint = pressed?.['params'] as Record<string, unknown>
    const lastMovePoint = lastMove?.['params'] as Record<string, unknown>
    expect([lastMovePoint['x'], lastMovePoint['y']]).toEqual([pressPoint['x'], pressPoint['y']])
    // 按下到松手之间真的有停顿，而不是同一毫秒内完成。
    const heldIndex = fake.received.indexOf(pressed as Record<string, unknown>)
    const releasedIndex = fake.received.findIndex(
      (message) =>
        message['method'] === 'Input.dispatchMouseEvent' &&
        (message['params'] as Record<string, unknown>)['type'] === 'mouseReleased',
    )
    const heldMs = (fake.receivedAt[releasedIndex] ?? 0) - (fake.receivedAt[heldIndex] ?? 0)
    expect(heldMs).toBeGreaterThanOrEqual(40)
  })

  it('sends one keystroke at a time when humanized', async () => {
    const outcome = await runAppAction({
      action: 'type',
      port: fake.port,
      selector: 'input[name=title]',
      text: 'hi 好',
      clear: true,
      humanize: true,
      seed: 3,
      saveDir: await saveDir(),
    })
    expect(outcome.output).toMatch(/humanized: .*4 keystroke\(s\)/)
    const inserted = fake.received
      .filter((message) => message['method'] === 'Input.insertText')
      .map((message) => String((message['params'] as Record<string, unknown>)['text']))
    expect(inserted).toEqual(['h', 'i', ' ', '好'])
  })

  it('leaves humanization off unless asked or the target is external', async () => {
    const outcome = await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.primary',
      mode: 'pointer',
      saveDir: await saveDir(),
    })
    expect(outcome.metadata['humanized']).toBe(false)
    expect(outcome.output).not.toContain('humanized')
  })

  it('presses a key', async () => {
    const outcome = await runAppAction({
      action: 'press',
      port: fake.port,
      selector: 'input',
      key: 'Enter',
      saveDir: await saveDir(),
    })
    expect(outcome.output).toContain('Pressed Enter')
    const dispatched = fake.received.filter(
      (message) => message['method'] === 'Input.dispatchKeyEvent',
    )
    expect(dispatched.length).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(dispatched.at(-1))).toContain('Enter')
  })

  it('holds a key down and hesitates before it when humanized', async () => {
    const outcome = await runAppAction({
      action: 'press',
      port: fake.port,
      selector: 'input',
      key: 'Enter',
      humanize: true,
      seed: 9,
      saveDir: await saveDir(),
    })
    expect(outcome.metadata['humanized']).toBe(true)
    expect(outcome.output).toMatch(/humanized: \d+ms hold/)
    const indexOf = (type: string): number =>
      fake.received.findIndex(
        (message) =>
          message['method'] === 'Input.dispatchKeyEvent' &&
          (message['params'] as Record<string, unknown>)['type'] === type,
      )
    const down = indexOf('keyDown')
    const up = indexOf('keyUp')
    expect(down).toBeGreaterThanOrEqual(0)
    expect(up).toBeGreaterThan(down)
    // 按下到松手之间真的有停顿，而不是同一毫秒。
    expect((fake.receivedAt[up] ?? 0) - (fake.receivedAt[down] ?? 0)).toBeGreaterThanOrEqual(40)
  })

  it('waits for a selector', async () => {
    const outcome = await runAppAction({
      action: 'wait',
      port: fake.port,
      selector: 'main.ready',
      timeoutMs: 1_000,
      saveDir: await saveDir(),
    })
    expect(outcome.output).toContain('Condition met')
  })

  it('collects console output', async () => {
    const outcome = await runAppAction({
      action: 'console',
      port: fake.port,
      durationMs: 250,
      saveDir: await saveDir(),
    })
    expect(outcome.output).toContain('boot ok')
    expect(outcome.output).toContain('1 console/exception/log event')
  })

  it('captures a screenshot, attaches the data URL and saves the file', async () => {
    const dir = await saveDir()
    const outcome = await runAppAction({
      action: 'screenshot',
      port: fake.port,
      label: 'check',
      saveDir: dir,
    })
    expect(outcome.images?.[0]).toMatch(/^data:image\/jpeg;base64,/)
    const detail = outcome.metadata['screenshot'] as Record<string, unknown>
    const path = String(detail['path'])
    expect(path).toContain(dir)
    expect((await readFile(path)).toString()).toBe('fake-jpeg')
    expect(detail['width']).toBe(800)
    expect(detail['height']).toBe(600)
  })

  it('fails with a clear message when nothing listens on the port', async () => {
    await expect(
      runAppAction({
        action: 'evaluate',
        port: 1,
        expression: '1',
        saveDir: await saveDir(),
      }),
    ).rejects.toThrow(/No DevTools endpoint/)
  })

  it('uploads a workspace file into an <input type="file">', async () => {
    const dir = await saveDir()
    await writeFile(join(dir, 'cover.png'), 'fake-png')
    const outcome = await runAppAction({
      action: 'upload',
      port: fake.port,
      selector: 'input[type=file]',
      files: ['cover.png'],
      root: dir,
      saveDir: dir,
    })
    expect(outcome.output).toContain('Uploaded 1 file(s)')
    expect(outcome.output).toContain('cover.png')
    expect(outcome.metadata['uploaded']).toBe(1)
    const call = fake.received.find((message) => message['method'] === 'DOM.setFileInputFiles')
    expect(call).toBeTruthy()
    const params = (call?.['params'] ?? {}) as Record<string, unknown>
    expect(params['objectId']).toBe('node-1')
    expect(String((params['files'] as string[])[0])).toContain('cover.png')
  })

  it('refuses an upload path outside the workspace', async () => {
    const inside = await saveDir()
    const outside = await saveDir()
    await writeFile(join(outside, 'leak.png'), 'x')
    await expect(
      runAppAction({
        action: 'upload',
        port: fake.port,
        selector: 'input[type=file]',
        files: [join(outside, 'leak.png')],
        root: inside,
        saveDir: inside,
      }),
    ).rejects.toThrow(/outside the workspace/)
  })

  it('refuses upload when the selector is not a file input', async () => {
    const dir = await saveDir()
    await writeFile(join(dir, 'cover.png'), 'fake-png')
    await expect(
      runAppAction({
        action: 'upload',
        port: fake.port,
        selector: 'div.uploader',
        files: ['cover.png'],
        root: dir,
        saveDir: dir,
      }),
    ).rejects.toThrow(/needs a file input/)
  })

  it('clicks with a real pointer event in pointer mode', async () => {
    const outcome = await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.primary',
      mode: 'pointer',
      saveDir: await saveDir(),
    })
    expect(outcome.output).toContain('real pointer event')
    expect(outcome.metadata['clickMode']).toBe('pointer')
    const dispatched = fake.received.filter(
      (message) => message['method'] === 'Input.dispatchMouseEvent',
    )
    expect(dispatched.map((message) => (message['params'] as Record<string, unknown>)['type'])).toEqual([
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
    ])
    const pressed = dispatched[1]?.['params'] as Record<string, unknown>
    expect(pressed['x']).toBe(12)
    expect(pressed['y']).toBe(34)
  })

  it('falls back to el.click() in auto mode when the element has no box', async () => {
    const outcome = await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.hidden',
      saveDir: await saveDir(),
    })
    expect(outcome.output).toContain('BUTTON')
    expect(fake.received.some((message) => message['method'] === 'Input.dispatchMouseEvent')).toBe(false)
  })

  it('blocks the run and starts a backoff when a click lands on a slider challenge', async () => {
    fake.risk = {
      url: 'https://s.taobao.com/search?q=ssd',
      title: 'ssd_淘宝搜索',
      text: '请拖动滑块完成验证，然后点击确认',
      frames: [],
      hits: ['#nc_1_wrapper'],
      passwordInput: false,
    }
    const error = await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.primary',
      humanize: false,
      detectRisk: true,
      saveDir: await saveDir(),
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(RiskBlockedError)
    expect((error as Error).message).toContain('风控拦截')
    expect((error as Error).message).toContain('nc_1_wrapper')

    // 冷却期内交互动作在发命令之前就被拒绝，页面不会再被点一下。
    fake.received.length = 0
    await expect(
      runAppAction({
        action: 'click',
        port: fake.port,
        selector: 'button.primary',
        humanize: false,
        detectRisk: true,
        saveDir: await saveDir(),
      }),
    ).rejects.toThrow(/风控退避中/)
    expect(fake.received).toHaveLength(0)
  })

  it('checks the page before an interactive action so no click lands on a challenge', async () => {
    fake.risk = {
      url: 'https://s.taobao.com/search?q=ssd',
      title: 'ssd_淘宝搜索',
      text: '',
      frames: ['https://h5api.m.taobao.com/_____tmd_____/punish?x5secdata=1'],
      hits: [],
      passwordInput: false,
    }
    const error = await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.primary',
      humanize: false,
      detectRisk: true,
      saveDir: await saveDir(),
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(RiskBlockedError)
    expect((error as Error).message).toContain('本次动作没有发送')
    // 前置巡检只读页面：一个鼠标事件都不应该发出去。
    expect(fake.received.some((message) => message['method'] === 'Input.dispatchMouseEvent')).toBe(false)
    expect(fake.received.some((message) => message['method'] === 'Input.insertText')).toBe(false)

    // 动作后的巡检仍然要在：这次是前置巡检主动记的冷却，不能白点。
    await expect(
      runAppAction({
        action: 'type',
        port: fake.port,
        selector: 'input.email',
        text: 'hi',
        humanize: false,
        detectRisk: true,
        saveDir: await saveDir(),
      }),
    ).rejects.toThrow(/风控退避中/)
  })

  it('keeps read-only actions usable during a backoff so the page can be inspected', async () => {
    fake.risk = {
      url: 'https://s.taobao.com/punish?x=1',
      title: '验证',
      text: '',
      frames: [],
      hits: [],
      passwordInput: false,
    }
    await expect(
      runAppAction({
        action: 'click',
        port: fake.port,
        selector: 'button.primary',
        humanize: false,
        detectRisk: true,
        saveDir: await saveDir(),
      }),
    ).rejects.toThrow(/风控拦截/)

    const looked = await runAppAction({
      action: 'evaluate',
      port: fake.port,
      expression: 'document.title',
      detectRisk: true,
      saveDir: await saveDir(),
    })
    expect(looked.output).toContain('Fake App')
    expect(looked.output).toContain('[风控拦截]')
  })

  it('lets an explicit detectRisk:false continue past a challenge', async () => {
    fake.risk = {
      url: 'https://s.taobao.com/punish?x=1',
      title: '验证',
      text: '拖动滑块',
      frames: [],
      hits: [],
      passwordInput: false,
    }
    const outcome = await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.primary',
      humanize: false,
      detectRisk: true,
      saveDir: await saveDir(),
    }).catch((caught: unknown) => caught)
    expect(outcome).toBeInstanceOf(RiskBlockedError)

    const forced = await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.primary',
      humanize: false,
      detectRisk: false,
      saveDir: await saveDir(),
    })
    expect(forced.output).toContain('BUTTON')
  })

  it('warns on a bare 验证码 mention without stopping the run', async () => {
    fake.risk = {
      url: 'https://s.taobao.com/search?q=ssd',
      title: '淘宝搜索',
      text: '请输入手机号获取短信验证码',
      frames: [],
      hits: [],
      passwordInput: false,
    }
    const outcome = await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.primary',
      humanize: false,
      detectRisk: true,
      saveDir: await saveDir(),
    })
    expect(outcome.output).toContain('[风控提示]')
    expect(outcome.metadata['riskSignals']).toBeTruthy()
    // 只是提示，冷却没有建立：下一次点击照常发得出去。
    fake.received.length = 0
    await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.primary',
      humanize: false,
      detectRisk: true,
      saveDir: await saveDir(),
    })
    expect(fake.received.some((message) => message['method'] === 'Input.dispatchMouseEvent')).toBe(true)
  })

  it('leaves a clean page untouched and never inspects local targets by default', async () => {
    const clean = await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.primary',
      humanize: false,
      detectRisk: true,
      saveDir: await saveDir(),
    })
    expect(clean.output).not.toContain('风控')
    expect(clean.metadata['riskSignals']).toBeUndefined()

    // 默认值来自目标 URL：fake 端点报的是 localhost，所以不巡检。
    fake.risk = {
      url: 'http://localhost:3000/',
      title: 'Fake App',
      text: '拖动滑块完成验证',
      frames: [],
      hits: [],
      passwordInput: false,
    }
    const local = await runAppAction({
      action: 'click',
      port: fake.port,
      selector: 'button.primary',
      humanize: false,
      saveDir: await saveDir(),
    })
    expect(local.output).not.toContain('风控')
  })
})

describe('tool registration', () => {
  it('exposes the app tools and start_process env in the model tool list', () => {
    const names = pilotTools.map((tool) => tool.name)
    expect(names).toEqual(expect.arrayContaining([APP_TARGETS, APP_CONTROL, LIST_WINDOWS]))
    const start = pilotTools.find((tool) => tool.name === START_PROCESS)
    const properties = start?.inputSchema['properties'] as Record<string, unknown>
    expect(Object.keys(properties)).toContain('env')
    const control = pilotTools.find((tool) => tool.name === APP_CONTROL)
    expect(control?.risk).toBe('exec')
  })
})

describe('executePilotTool wiring', () => {
  const host = async (): Promise<ToolHost> => ({
    root: process.cwd(),
    screenshotDir: await saveDir(),
    remember: async () => ({ id: 'memory-1' }),
    updatePlan: () => undefined,
    proposeSelfUpdate: async () => ({ version: 1 }),
  })

  it('routes app_targets through the tool layer', async () => {
    const result = await executePilotTool(
      APP_TARGETS,
      { port: fake.port },
      await host(),
      new AbortController().signal,
    )
    expect(result.ok).toBe(true)
    expect(result.output).toContain('Fake App')
    expect(result.metadata?.['count']).toBe(1)
  })

  it('routes app_control through the tool layer and keeps image metadata', async () => {
    const evaluate = await executePilotTool(
      APP_CONTROL,
      { action: 'evaluate', port: fake.port, expression: 'document.title' },
      await host(),
      new AbortController().signal,
    )
    expect(evaluate.ok).toBe(true)
    expect(evaluate.output).toBe('Fake App')

    const shot = await executePilotTool(
      APP_CONTROL,
      { action: 'screenshot', port: fake.port, label: 'wired' },
      await host(),
      new AbortController().signal,
    )
    expect(shot.ok).toBe(true)
    expect(Array.isArray(shot.metadata?.['images'])).toBe(true)
    expect(shot.metadata?.['screenshot']).toBeTruthy()
  })

  it('rejects an unknown action with a clear message', async () => {
    await expect(
      executePilotTool(
        APP_CONTROL,
        { action: 'teleport', port: fake.port },
        await host(),
        new AbortController().signal,
      ),
    ).rejects.toThrow(/action must be one of/)
  })
})

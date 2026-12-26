/**
 * 把「一个账号」变成「一个真的浏览器进程」。
 *
 * 三件事由这里保证：
 * 1. **目录不共用** —— 每条账号都带自己的 `--user-data-dir`，这是登录态不串号
 *    的唯一前提；共用目录时后登录的号会覆盖前一个。
 * 2. **端口不共用** —— 每条账号一个固定 DevTools 端口，工具层据此连对进程。
 * 3. **重复启动被识别** —— profile 目录有单例锁，同一目录起第二个进程会静默
 *    退出并丢掉新给的端口；所以先探测端口，活着就直接复用。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import WebSocket from 'ws'
import type { BrowserAccount, BrowserKind } from '../../shared/browser-accounts'

export interface BrowserExecutable {
  kind: BrowserKind
  label: string
  path: string
}

/** 候选路径按「最可能装在这里」排序，返回第一个真实存在的。 */
function candidates(kind: BrowserKind): string[] {
  const env = process.env
  const programFiles = env['ProgramFiles'] ?? 'C:\\Program Files'
  const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const localAppData = env['LOCALAPPDATA'] ?? ''

  if (process.platform === 'win32') {
    const edge = [
      join(programFilesX86, 'Microsoft/Edge/Application/msedge.exe'),
      join(programFiles, 'Microsoft/Edge/Application/msedge.exe'),
      ...(localAppData ? [join(localAppData, 'Microsoft/Edge/Application/msedge.exe')] : []),
    ]
    const chrome = [
      join(programFiles, 'Google/Chrome/Application/chrome.exe'),
      join(programFilesX86, 'Google/Chrome/Application/chrome.exe'),
      ...(localAppData ? [join(localAppData, 'Google/Chrome/Application/chrome.exe')] : []),
    ]
    return kind === 'edge' ? edge : chrome
  }
  if (process.platform === 'darwin') {
    return kind === 'edge'
      ? ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
      : ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  }
  return kind === 'edge'
    ? ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable']
    : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']
}

/** 本机装了哪些 Chromium 系浏览器。全部找不到时界面提示换一个或手填路径。 */
export function detectBrowsers(): BrowserExecutable[] {
  const found: BrowserExecutable[] = []
  for (const kind of ['edge', 'chrome'] as const) {
    const path = candidates(kind).find((item) => existsSync(item))
    if (path) found.push({ kind, label: kind === 'edge' ? 'Microsoft Edge' : 'Google Chrome', path })
  }
  return found
}

export function executableFor(kind: BrowserKind): BrowserExecutable | null {
  return detectBrowsers().find((item) => item.kind === kind) ?? null
}

/** 该端口上是否已经有一个可用的 DevTools 端点。 */
export async function isCdpAlive(port: number, timeoutMs = 1200): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0) return false
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return false
    const body = (await response.json()) as { webSocketDebuggerUrl?: string }
    return typeof body.webSocketDebuggerUrl === 'string'
  } catch {
    return false
  }
}

/** 端口能否被本机绑定；用来区分「我们的浏览器还没起来」和「端口被别人占了」。 */
export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.once('listening', () => {
      server.close(() => resolve(true))
    })
    server.listen(port, '127.0.0.1')
  })
}

export interface LaunchOutcome {
  /** `running` = 本来就开着，直接复用；`started` = 这次新起的。 */
  state: 'running' | 'started'
  port: number
  pid?: number
  executable: string
  profileDir: string
  /** 复用的是用户确认过归属的旧窗口（没有启动标记，这次补上）。 */
  adopted?: boolean
  /** 这次打开/复用有没有把窗口切到前台（最小化会先还原）。 */
  focused?: boolean
  /** 复用时按调用方这次给的 url 重新导航到的地址。 */
  navigatedUrl?: string
}

export interface LaunchOptions {
  /** 覆盖默认的入口页（默认用账号里记的 loginUrl）。 */
  url?: string
  /** 等 CDP 就绪的上限，冷启动默认给 25 秒。 */
  timeoutMs?: number
  /**
   * 端口上已有浏览器但没有本账号的启动标记时，是否直接认领它。
   *
   * 默认 false：宁可报错也不猜。猜错的代价是把内容发到另一个人手上，
   * 而报错只是让用户多点一下「认领这个窗口」。
   */
  adopt?: boolean
}

/** 启动标记文件名，写在各自的 profile 目录里，删 profile 时一并清掉。 */
const MARKER_FILE = '.pilot-account.json'

export interface AccountMarker {
  accountId: string
  port: number
  launchedAt: string
}

export function markerPath(profileDir: string): string {
  return join(profileDir, MARKER_FILE)
}

export async function readAccountMarker(profileDir: string): Promise<AccountMarker | null> {
  if (!profileDir) return null
  try {
    const raw = await readFile(markerPath(profileDir), 'utf8')
    const parsed = JSON.parse(raw) as Partial<AccountMarker>
    if (typeof parsed.port !== 'number' || !Number.isInteger(parsed.port)) return null
    return {
      accountId: typeof parsed.accountId === 'string' ? parsed.accountId : '',
      port: parsed.port,
      launchedAt: typeof parsed.launchedAt === 'string' ? parsed.launchedAt : '',
    }
  } catch {
    return null
  }
}

/** 记下「这个端口上的浏览器是本账号起的」，之后复用时据此判定归属。 */
export async function writeAccountMarker(account: BrowserAccount): Promise<void> {
  if (!account.profileDir) return
  await mkdir(account.profileDir, { recursive: true })
  const marker: AccountMarker = {
    accountId: account.id,
    port: account.port,
    launchedAt: new Date().toISOString(),
  }
  await writeFile(markerPath(account.profileDir), `${JSON.stringify(marker, null, 2)}\n`, 'utf8')
}

/**
 * 端口上那个浏览器是否由本账号启动。
 *
 * 只比端口与账号 id：profile 目录相同即意味着单例锁保证只有一个进程，
 * 而端口相同 + 目录相同就能确定「这个 CDP 端点属于这份登录态」。
 * `accountId` 为空是兼容手工迁移过来的旧标记，这种标记只认端口。
 */
export async function portOwnedByAccount(account: BrowserAccount): Promise<boolean> {
  const marker = await readAccountMarker(account.profileDir)
  if (!marker || marker.port !== account.port) return false
  return marker.accountId === '' || marker.accountId === account.id
}

function launchArgs(account: BrowserAccount, url: string): string[] {
  return [
    `--remote-debugging-port=${account.port}`,
    `--user-data-dir=${account.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    // 去掉自动化痕迹：不少创作平台在登录环节对 navigator.webdriver 敏感。
    '--disable-blink-features=AutomationControlled',
    ...(url ? [url] : []),
  ]
}

/** `/json/list` 里的一条 target。 */
interface CdpTarget {
  id?: unknown
  type?: unknown
  url?: unknown
  webSocketDebuggerUrl?: unknown
}

async function cdpTargets(port: number): Promise<CdpTarget[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2500) })
  const list = (await response.json()) as unknown
  return Array.isArray(list) ? (list as CdpTarget[]) : []
}

/** 在 `/json/list` 的结果里挑一个真实页面（跳过 service worker、debugger 之类的 target）。 */
export function pickPageTarget(targets: CdpTarget[]): string | null {
  for (const target of targets) {
    if (target.type !== 'page') continue
    if (typeof target.id !== 'string' || target.id === '') continue
    return target.id
  }
  return null
}

/** 一个极简的 browser 级 CDP 调用：按顺序发几条命令，拿每条命令的 result。 */
async function cdpBrowserCommands(
  port: number,
  commands: Array<{ method: string; params?: Record<string, unknown> }>,
  timeoutMs = 3000,
): Promise<Array<Record<string, unknown> | null>> {
  const empty = commands.map(() => null)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })
    const body = (await response.json()) as { webSocketDebuggerUrl?: unknown }
    const wsUrl = typeof body.webSocketDebuggerUrl === 'string' ? body.webSocketDebuggerUrl : ''
    if (!wsUrl) return empty
    return await new Promise((resolve) => {
      const results: Array<Record<string, unknown> | null> = commands.map(() => null)
      const socket = new WebSocket(wsUrl, { handshakeTimeout: timeoutMs })
      const finish = (): void => {
        clearTimeout(timer)
        try {
          socket.close()
        } catch {
          // 连接可能已经断了。
        }
        resolve(results)
      }
      const timer = setTimeout(finish, timeoutMs)
      const send = (index: number): void => {
        const command = commands[index]
        if (!command) {
          finish()
          return
        }
        socket.send(JSON.stringify({ id: index + 1, method: command.method, params: command.params ?? {} }))
      }
      socket.once('open', () => {
        socket.on('message', (raw) => {
          try {
            const parsed = JSON.parse(String(raw)) as { id?: number; result?: Record<string, unknown> }
            const index = (parsed.id ?? 0) - 1
            if (index < 0 || index >= commands.length) return
            results[index] = parsed.result ?? null
            send(index + 1)
          } catch {
            finish()
          }
        })
        send(0)
      })
      socket.once('error', finish)
    })
  } catch {
    return empty
  }
}

/**
 * 把端口上的账号窗口切到前台；最小化时先还原成普通窗口。
 *
 * 复用的窗口经常是被别的窗口压在后面或最小化的：不置前的话用户根本看不到它，
 * 工具却让用户「在这个窗口里登录」，结果就是「提示要登录但没见到页面」。
 * 失败只回报原因，不抛错——置前是辅助动作，不能让打开本身失败。
 */
export async function focusAccountWindow(port: number): Promise<{ ok: boolean; reason?: string }> {
  if (!(await isCdpAlive(port))) return { ok: false, reason: '端口上没有浏览器在跑' }
  try {
    const targetId = pickPageTarget(await cdpTargets(port))
    if (!targetId) return { ok: false, reason: '窗口里没有可置前的页面' }
    const [info] = await cdpBrowserCommands(port, [{ method: 'Browser.getWindowForTarget', params: { targetId } }])
    const window = info as { windowId?: unknown; bounds?: { windowState?: unknown } } | null
    const windowId = typeof window?.windowId === 'number' ? window.windowId : null
    if (windowId !== null && window?.bounds?.windowState === 'minimized') {
      // 最小化的窗口 activate 不一定能还原，先显式设回普通窗口；全屏的本来就看得见，不去动它。
      await cdpBrowserCommands(port, [
        { method: 'Browser.setWindowBounds', params: { windowId, bounds: { windowState: 'normal' } } },
      ])
    }
    const activated = await fetch(`http://127.0.0.1:${port}/json/activate/${encodeURIComponent(targetId)}`, {
      signal: AbortSignal.timeout(2500),
    })
    return activated.ok ? { ok: true } : { ok: false, reason: `activate ${activated.status}` }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** 让已开窗口的当前页面跳到指定地址；端口没开或页面不接受时返回 false。 */
export async function navigateAccountPage(port: number, url: string): Promise<boolean> {
  if (!url || !(await isCdpAlive(port))) return false
  try {
    const page = (await cdpTargets(port)).find(
      (item) => item.type === 'page' && typeof item.webSocketDebuggerUrl === 'string' && item.webSocketDebuggerUrl !== '',
    )
    if (!page) return false
    return await new Promise<boolean>((resolve) => {
      const socket = new WebSocket(page.webSocketDebuggerUrl as string, { handshakeTimeout: 3000 })
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: boolean): void => {
        if (timer) clearTimeout(timer)
        try {
          socket.close()
        } catch {
          // 连接可能已经断了。
        }
        resolve(value)
      }
      timer = setTimeout(() => finish(false), 4000)
      socket.once('open', () => {
        socket.send(JSON.stringify({ id: 1, method: 'Page.navigate', params: { url } }))
      })
      socket.on('message', (raw) => {
        try {
          const parsed = JSON.parse(String(raw)) as { id?: number; error?: { message?: string } }
          if (parsed.id === 1) finish(!parsed.error)
        } catch {
          finish(false)
        }
      })
      socket.once('error', () => finish(false))
    })
  } catch {
    return false
  }
}

/** 复用或新起之后共用的收尾：复用时按需导航，再把窗口切到前台。 */
async function bringUpWindow(outcome: LaunchOutcome, requestedUrl: string): Promise<LaunchOutcome> {
  const navigatedUrl = requestedUrl && (await navigateAccountPage(outcome.port, requestedUrl)) ? requestedUrl : ''
  const focus = await focusAccountWindow(outcome.port)
  return { ...outcome, focused: focus.ok, ...(navigatedUrl ? { navigatedUrl } : {}) }
}

/**
 * 打开（或复用）某个账号的浏览器，等 CDP 真正可用再返回。
 *
 * 失败时给的是「下一步怎么办」，不是底层错误码：最常见两种是浏览器没装、
 * 以及同一个 profile 已经被另一个窗口占着。
 */
export async function launchAccount(
  account: BrowserAccount,
  options: LaunchOptions = {},
): Promise<LaunchOutcome> {
  const requestedUrl = (options.url ?? '').trim()
  const url = requestedUrl || account.loginUrl || ''
  if (await isCdpAlive(account.port)) {
    // 端口活着不等于「这个号已经登录」：别的账号、用户手工开的窗口、别的工具
    // 都可能占着同一个号。没有本账号的启动标记就不复用，否则会把内容发到别人的号上。
    if (!(await portOwnedByAccount(account))) {
      if (!options.adopt) {
        throw new Error(
          `端口 ${account.port} 上已经有一个浏览器在跑，但它不是这个账号启动的（可能是另一个账号，或者是手工开的窗口）。` +
            `直接复用会把内容发到那个号上。确认那就是「${account.label}」的话，在账号卡片上点「认领这个窗口」；` +
            `不是的话，把这个账号的端口改成别的。`,
        )
      }
      await writeAccountMarker(account)
      return await bringUpWindow(
        {
          state: 'running',
          port: account.port,
          executable: executableFor(account.browser)?.path ?? '',
          profileDir: account.profileDir,
          adopted: true,
        },
        requestedUrl,
      )
    }
    // 复用的窗口可能最小化、或被别的窗口压在后面：置前交给 bringUpWindow，
    // 显式传了 url 的复用也真的导航过去（以前这个参数被静默忽略）。
    return await bringUpWindow(
      {
        state: 'running',
        port: account.port,
        executable: executableFor(account.browser)?.path ?? '',
        profileDir: account.profileDir,
      },
      requestedUrl,
    )
  }

  const exe = executableFor(account.browser)
  if (!exe) {
    const others = detectBrowsers()
    const hint =
      others.length > 0
        ? `本机只找到 ${others.map((item) => item.label).join('、')}，把账号的浏览器改成它即可。`
        : '本机没有找到 Edge 或 Chrome，请先安装其中一个。'
    throw new Error(`没有找到 ${{ edge: 'Microsoft Edge', chrome: 'Google Chrome' }[account.browser]} 的可执行文件。${hint}`)
  }
  if (!account.profileDir) throw new Error('这个账号没有 profile 目录，先编辑账号补上')

  const free = await isPortFree(account.port)
  if (!free) {
    throw new Error(
      `端口 ${account.port} 已被别的程序占用。改一下这个账号的端口（建议换 ${account.port + 1}），再重新打开。`,
    )
  }

  const child = spawn(exe.path, launchArgs(account, url), {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  })
  child.unref()
  const pid = child.pid

  const deadline = Date.now() + (options.timeoutMs ?? 25_000)
  while (Date.now() < deadline) {
    if (await isCdpAlive(account.port, 1500)) {
      await writeAccountMarker(account)
      return await bringUpWindow(
        { state: 'started', port: account.port, pid, executable: exe.path, profileDir: account.profileDir },
        '',
      )
    }
    if (!(await isPortFree(account.port))) {
      // 进程已经占住端口，只是还没把 CDP 端点暴露出来，继续等。
      await new Promise((resolve) => setTimeout(resolve, 400))
      continue
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }

  throw new Error(
    `浏览器没有在 ${Math.round((options.timeoutMs ?? 25_000) / 1000)} 秒内就绪。` +
      `最常见的原因是同一个 profile 目录已经被另一个浏览器窗口打开（单例锁会让新进程静默退出），` +
      `先关掉那个窗口再试。profile 目录：${account.profileDir}`,
  )
}

/**
 * 读这个浏览器里的 cookie **名字与域名**（不读值），包含 `HttpOnly` 的那些。
 *
 * 为什么不能只用 `document.cookie`：真正的会话凭据几乎都是 `HttpOnly`
 * （微信公众号的 `slave_sid`、小红书的 `x-user-id-*` 都是），页面上根本读不到，
 * 于是一个登着的号会被判成「读不出信号」。这里走 CDP 的 `Storage.getCookies`，
 * 只拿名字、域名和是否 HttpOnly，不把 cookie 值带进内存之后的任何地方。
 *
 * 失败（旧版浏览器不支持该方法、连接超时）一律返回空数组：探测多层信号叠加，
 * 少一层不能让整体报错。
 */
export async function listCdpCookieNames(
  port: number,
): Promise<Array<{ name: string; domain: string; httpOnly: boolean }>> {
  if (!(await isCdpAlive(port))) return []
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(2000),
    })
    const body = (await response.json()) as { webSocketDebuggerUrl?: string }
    const url = body.webSocketDebuggerUrl
    if (!url) return []
    return await new Promise((resolve) => {
      const socket = new WebSocket(url, { handshakeTimeout: 3000 })
      const timer = setTimeout(() => {
        try {
          socket.close()
        } catch {
          // 连接可能已经断了。
        }
        resolve([])
      }, 4000)
      socket.once('open', () => {
        socket.send(JSON.stringify({ id: 1, method: 'Storage.getCookies', params: {} }))
      })
      socket.once('message', (raw) => {
        clearTimeout(timer)
        try {
          socket.close()
        } catch {
          // 连接可能已经断了。
        }
        try {
          const parsed = JSON.parse(String(raw)) as {
            result?: { cookies?: Array<Record<string, unknown>> }
          }
          const list = Array.isArray(parsed.result?.cookies) ? parsed.result.cookies : []
          resolve(
            list
              .map((item) => ({
                name: typeof item['name'] === 'string' ? item['name'] : '',
                domain: typeof item['domain'] === 'string' ? item['domain'] : '',
                httpOnly: item['httpOnly'] === true,
              }))
              .filter((item) => item.name !== ''),
          )
        } catch {
          resolve([])
        }
      })
      socket.once('error', () => {
        clearTimeout(timer)
        resolve([])
      })
    })
  } catch {
    return []
  }
}

/** 通过 CDP 关掉这个账号自己的浏览器（只关它，不影响其他账号）。 */
export async function closeAccount(port: number): Promise<boolean> {
  if (!(await isCdpAlive(port))) return false
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(2000),
    })
    const body = (await response.json()) as { webSocketDebuggerUrl?: string }
    const url = body.webSocketDebuggerUrl
    if (!url) return false
    return await new Promise<boolean>((resolve) => {
      const socket = new WebSocket(url, { handshakeTimeout: 3000 })
      const done = (value: boolean): void => {
        try {
          socket.close()
        } catch {
          // 连接可能已经断了。
        }
        resolve(value)
      }
      socket.once('open', () => {
        socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
        // 关闭后连接会被对端切断，等一小会儿再回报成功。
        setTimeout(() => done(true), 800)
      })
      socket.once('error', () => done(false))
      socket.once('close', () => done(true))
    })
  } catch {
    return false
  }
}

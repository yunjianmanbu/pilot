// 应用的本地服务：内置浏览器（以及外部浏览器）打开应用时，页面从这里来。
//
// 为什么必须是 HTTP 而不是 file://：应用要调用插件路由，而 file:// 页面拿到
// 的 origin 是 null，浏览器按同源策略会拦掉 fetch；应用里的相对资源也没法解析。
// 所以这里起一个只监听 127.0.0.1 的服务，端口每次启动随机，路径按应用隔离。
//
// 鉴权只有一条：进程级随机票据。票据靠 URL 里的 `t` 参数传进来，校验通过后
// 写一个 SameSite=Strict + HttpOnly 的 cookie，页面后续的静态资源与 /call 请求
// 都靠它。票据不落盘、不出现在日志里，进程退出即失效。
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { readAppSpec } from './app-spec'
import { callAppRoute } from './app-call'
import { injectWebBridge, renderMiniHostPage } from './app-host-page'
import { appsRoot } from './studio'
import type { PluginHost, PluginSession } from './runtime'

const COOKIE = 'pilot_app_ticket'
const MAX_CALL_BYTES = 256 * 1024

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
}

export interface AppPreviewDeps {
  /**
   * 应用宿主（`~/.pilot/apps` 那一套，与任何一个工作区无关）。
   * 它只装应用、不扫工作区插件；拿不到用户主目录时返回 null。
   */
  appHost(): PluginHost | null
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** 本机预览的身份：就是这个用户在电脑上自己看，权限取插件被授予的那一份。 */
function desktopSession(permissions: string[]): PluginSession {
  return {
    subject: 'desktop:app-preview',
    roles: [],
    permissions,
    expiresAt: null,
    profile: { kind: 'desktop', label: '内置浏览器' },
  }
}

export class AppPreviewServer {
  private server: Server | null = null
  private origin = ''
  private starting: Promise<string> | null = null
  private readonly ticket = randomBytes(24).toString('hex')
  /** 应用 id → 它所属的工作区。只记录从面板里打开过的应用，避免猜路径。 */
  private readonly scopes = new Map<string, string>()

  constructor(private readonly deps: AppPreviewDeps) {}

  /** 起一次服务；重复调用复用同一个端口。 */
  async ensure(): Promise<string> {
    if (this.origin) return this.origin
    if (this.starting) return this.starting
    this.starting = new Promise<string>((resolvePromise, reject) => {
      const server = createServer((req, res) => {
        void this.handle(req, res).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
          }
          res.end(message)
        })
      })
      server.on('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (!address || typeof address === 'string') {
          reject(new Error('应用服务没有拿到端口'))
          return
        }
        this.server = server
        this.origin = `http://127.0.0.1:${address.port}`
        resolvePromise(this.origin)
      })
    })
    return this.starting
  }

  /** 打开某个应用时用的地址（带票据，只在内置浏览器里使用）。 */
  async url(id: string, root: string): Promise<string> {
    this.scopes.set(id, root)
    const origin = await this.ensure()
    return `${origin}/a/${encodeURIComponent(id)}/?t=${this.ticket}`
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = null
    this.origin = ''
    this.starting = null
    if (!server) return
    await new Promise<void>((done) => server.close(() => done()))
  }

  private ticketFrom(headers: Record<string, string | string[] | undefined>, query: URLSearchParams): string {
    const fromHeader = headers['x-pilot-app-token']
    if (typeof fromHeader === 'string' && fromHeader) return fromHeader
    const fromQuery = query.get('t')
    if (fromQuery) return fromQuery
    const cookie = headers.cookie
    if (typeof cookie === 'string') {
      for (const part of cookie.split(';')) {
        const [name, ...rest] = part.trim().split('=')
        if (name === COOKIE) return rest.join('=')
      }
    }
    return ''
  }

  private async handle(
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] !== 'a' || !parts[1]) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    const id = decodeURIComponent(parts[1])
    const rest = parts
      .slice(2)
      .map((part) => decodeURIComponent(part))
      .join('/')

    if (!safeEqual(this.ticketFrom(req.headers, url.searchParams), this.ticket)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('这个地址需要从 Pilot 里打开（票据无效）')
      return
    }
    res.setHeader('set-cookie', `${COOKIE}=${this.ticket}; Path=/; SameSite=Strict; HttpOnly`)
    res.setHeader('cache-control', 'no-store')

    const root = this.scopes.get(id) ?? ''
    if (!root) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('请先在 Pilot 的「应用」面板里打开它')
      return
    }
    const pluginHost = this.deps.appHost()
    if (!pluginHost) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('拿不到应用目录（用户主目录缺失）')
      return
    }

    const dir = join(appsRoot(root), id)
    const appDir = resolve(dir)
    if (!appDir.startsWith(resolve(appsRoot(root)) + sep)) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('应用 id 不合法')
      return
    }

    const spec = await readAppSpec(appDir, id).catch(() => null)
    if (!spec) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`应用 ${id} 的 app.json 读不出来`)
      return
    }

    if (rest === 'call') {
      await this.handleCall(req, res, pluginHost, id)
      return
    }

    if (rest === '' || rest === 'index.html') {
      if (spec.type === 'web') {
        await this.serveWebFile(res, appDir, spec.webEntry)
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(renderMiniHostPage(spec))
      return
    }

    if (spec.type !== 'web') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('这个应用没有静态文件')
      return
    }
    await this.serveWebFile(res, appDir, rest)
  }

  private async serveWebFile(
    res: import('node:http').ServerResponse,
    appDir: string,
    relative: string,
  ): Promise<void> {
    const webRoot = resolve(appDir, 'web')
    const target = resolve(webRoot, relative)
    if (target !== webRoot && !target.startsWith(webRoot + sep)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('路径越界')
      return
    }
    let file = target
    try {
      const info = await stat(file)
      if (info.isDirectory()) file = join(file, 'index.html')
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`缺少文件 web/${relative}`)
      return
    }
    let bytes: Buffer
    try {
      bytes = await readFile(file)
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`缺少文件 web/${relative}`)
      return
    }
    const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'
    if (type.startsWith('text/html')) {
      res.writeHead(200, { 'content-type': type })
      res.end(injectWebBridge(bytes.toString('utf8'), this.ticket))
      return
    }
    res.writeHead(200, { 'content-type': type })
    res.end(bytes)
  }

  private async handleCall(
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    host: PluginHost,
    id: string,
  ): Promise<void> {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('只接受 POST')
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.byteLength
      if (size > MAX_CALL_BYTES) {
        res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('提交的内容太大')
        return
      }
      chunks.push(buffer)
    }
    let parsed: Record<string, unknown>
    try {
      const raw = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown
      parsed = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('请求体不是 JSON')
      return
    }
    const route = typeof parsed.route === 'string' ? parsed.route.trim() : ''
    const method = typeof parsed.method === 'string' ? parsed.method.toUpperCase() : 'POST'
    const body =
      parsed.body && typeof parsed.body === 'object' && !Array.isArray(parsed.body)
        ? (parsed.body as Record<string, unknown>)
        : {}
    if (!route || route.length > 64) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: '缺少接口名' }))
      return
    }
    const status = await host.status()
    const plugin = status.plugins.find((item) => item.id === id && item.kind === 'app')
    try {
      const result = await callAppRoute(
        host,
        id,
        method,
        route,
        body,
        desktopSession(plugin?.granted ?? []),
      )
      const payload = result.body && typeof result.body === 'object' ? result.body : {}
      res.writeHead(result.status >= 400 ? result.status : 200, {
        'content-type': 'application/json; charset=utf-8',
      })
      res.end(JSON.stringify(payload))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: message }))
    }
  }
}

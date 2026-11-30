import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAppAction } from '../app-control'
import { runCommand } from '../../workspace'
import { buildUiaScript, type UiaScriptAction } from './uia-script'
import type {
  DriveHints,
  DriveStep,
  DriveStepDo,
  DriveSurface,
} from './types'

export interface AdapterState {
  lastHttpBody?: string
  lastHttpUrl?: string
  lastStdout?: string
  lastUiaText?: string
  lastAdbDump?: string
  lastToolOutput?: string
  images: string[]
}

export interface AdapterContext {
  root: string
  hints: DriveHints
  port?: number
  signal: AbortSignal
  screenshotDir?: string
  captureScreenshot?: (request: {
    target?: 'window' | 'screen'
    windowTitle?: string
    windowId?: string
    label?: string
    maxWidth?: number
  }) => Promise<{ ok: boolean; output: string; metadata?: Record<string, unknown> }>
  runDynamicTool?: (name: string, args: Record<string, unknown>) => Promise<{
    ok: boolean
    output: string
    error?: string
  }>
  state: AdapterState
}

export interface AdapterStepResult {
  ok: boolean
  output: string
  error?: string
  images?: string[]
  /** 实际干活的表面：跨表面步骤（如 cli 流程里的截图）会覆盖调用方的标签。 */
  surface?: DriveSurface
}

const SUPPORT: Record<DriveSurface, Set<DriveStepDo>> = {
  cdp: new Set([
    'evaluate',
    'click',
    'type',
    'press',
    'wait',
    'screenshot',
    'console',
    'assertText',
    'assertValue',
  ]),
  // 截图描述的是「屏幕上看得见什么」，与驱动面无关：一次 uia/http 驱动的流程
  // 中途插一步截图核对，不应该因为 surfaceOrder 里没有 screenshot 而报错。
  http: new Set(['http', 'assertText', 'wait', 'screenshot']),
  cli: new Set(['cli', 'assertText', 'screenshot']),
  playwright: new Set(),
  uia: new Set(['uia', 'assertText', 'screenshot']),
  adb: new Set(['adb', 'assertText', 'screenshot']),
  screenshot: new Set(['screenshot']),
  custom: new Set(['tool', 'assertText', 'screenshot']),
}

export function surfaceSupports(surface: DriveSurface, step: DriveStep): boolean {
  return SUPPORT[surface].has(step.do)
}

export function supportedStepKinds(surface: DriveSurface): DriveStepDo[] {
  return [...SUPPORT[surface]]
}

function requireString(value: string | undefined, field: string): string {
  if (!value || !value.trim()) throw new Error(`${field} is required for this step`)
  return value
}

function timeoutOf(step: DriveStep, fallback: number): number {
  const value = Number(step.timeoutMs)
  if (!Number.isFinite(value)) return fallback
  return Math.min(120_000, Math.max(500, Math.round(value)))
}

async function cdpStep(step: DriveStep, ctx: AdapterContext): Promise<AdapterStepResult> {
  const port = ctx.port ?? ctx.hints.port
  if (!port) throw new Error('No DevTools port is known; run drive_probe first or pass port')
  const saveDir = ctx.screenshotDir ?? join(tmpdir(), 'pilot-drive')
  const base = {
    port,
    saveDir,
    ...(ctx.hints.targetId ? { targetId: ctx.hints.targetId } : {}),
    ...(ctx.hints.targetTitle ? { targetTitle: ctx.hints.targetTitle } : {}),
    ...(ctx.hints.targetUrl ? { targetUrl: ctx.hints.targetUrl } : {}),
  }

  switch (step.do) {
    case 'evaluate': {
      const expression = requireString(step.expression, 'expression')
      const result = await runAppAction({ action: 'evaluate', expression, ...base })
      return { ok: true, output: result.output }
    }
    case 'click': {
      const selector = requireString(step.selector, 'selector')
      const result = await runAppAction({
        action: 'click',
        selector,
        nth: step.nth,
        ...(step.humanize !== undefined ? { humanize: step.humanize } : {}),
        ...(step.detectRisk !== undefined ? { detectRisk: step.detectRisk } : {}),
        ...base,
      })
      return { ok: true, output: result.output }
    }
    case 'type': {
      const selector = requireString(step.selector, 'selector')
      const result = await runAppAction({
        action: 'type',
        selector,
        nth: step.nth,
        text: step.text ?? '',
        clear: step.clear === true,
        ...(step.humanize !== undefined ? { humanize: step.humanize } : {}),
        ...(step.detectRisk !== undefined ? { detectRisk: step.detectRisk } : {}),
        ...base,
      })
      return { ok: true, output: result.output }
    }
    case 'press': {
      const result = await runAppAction({
        action: 'press',
        ...(step.selector ? { selector: step.selector } : {}),
        nth: step.nth,
        key: requireString(step.key, 'key'),
        ...(step.humanize !== undefined ? { humanize: step.humanize } : {}),
        ...(step.detectRisk !== undefined ? { detectRisk: step.detectRisk } : {}),
        ...base,
      })
      return { ok: true, output: result.output }
    }
    case 'wait': {
      const result = await runAppAction({
        action: 'wait',
        ...(step.selector ? { selector: step.selector } : {}),
        ...(step.expression ? { expression: step.expression } : {}),
        timeoutMs: timeoutOf(step, 5_000),
        ...base,
      })
      return { ok: true, output: result.output }
    }
    case 'console': {
      const result = await runAppAction({
        action: 'console',
        durationMs: step.durationMs,
        ...base,
      })
      return { ok: true, output: result.output }
    }
    case 'screenshot': {
      const result = await runAppAction({
        action: 'screenshot',
        ...(step.label ? { label: step.label } : {}),
        ...base,
      })
      return { ok: true, output: result.output, images: result.images ?? [] }
    }
    case 'assertText': {
      const text = step.text ?? step.expectText ?? ''
      if (!text) throw new Error('assertText needs text')
      const expression = step.selector
        ? `(() => { const el = document.querySelector(${JSON.stringify(step.selector)}); return el ? ((el.innerText || el.value || '').includes(${JSON.stringify(text)})) : false })()`
        : `document.body.innerText.includes(${JSON.stringify(text)})`
      const result = await runAppAction({ action: 'evaluate', expression, ...base })
      const ok = result.output.trim() === 'true'
      return {
        ok,
        output: ok ? `Found text: ${text}` : `Text not found: ${text}`,
        ...(ok ? {} : { error: `Text not found: ${text}` }),
      }
    }
    case 'assertValue': {
      const selector = requireString(step.selector, 'selector')
      const expected = step.value ?? step.text ?? ''
      const expression = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? (typeof el.value === 'string' ? el.value : el.textContent || '') : null })()`
      const result = await runAppAction({ action: 'evaluate', expression, ...base })
      const actual = result.output
      const ok = actual === expected || actual === JSON.stringify(expected)
      return {
        ok,
        output: ok ? `Value matches: ${expected}` : `Value mismatch. Expected ${JSON.stringify(expected)}, got ${actual}`,
        ...(ok ? {} : { error: `Value mismatch. Expected ${JSON.stringify(expected)}, got ${actual}` }),
      }
    }
    default:
      throw new Error(`cdp does not support step ${step.do}`)
  }
}

async function httpStep(step: DriveStep, ctx: AdapterContext): Promise<AdapterStepResult> {
  if (step.do === 'http') {
    const url = requireString(step.url ?? ctx.hints.url, 'url')
    const method = (step.method ?? 'GET').toUpperCase()
    const timeoutMs = timeoutOf(step, 15_000)
    const response = await fetch(url, {
      method,
      ...(step.headers ? { headers: step.headers } : {}),
      ...(method === 'GET' || method === 'HEAD' ? {} : { body: step.body ?? '' }),
      redirect: 'manual',
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]),
    })
    const body = await response.text().catch(() => '')
    ctx.state.lastHttpBody = body
    ctx.state.lastHttpUrl = url
    const expectedStatus = step.expectStatus
    const statusOk = expectedStatus
      ? response.status === expectedStatus
      : response.status >= 200 && response.status < 400
    if (!statusOk) {
      return {
        ok: false,
        output: body.slice(0, 1_500),
        error: `HTTP ${response.status} (expected ${expectedStatus ?? '2xx/3xx'}) from ${url}`,
      }
    }
    if (step.expectBody && !body.includes(step.expectBody)) {
      return {
        ok: false,
        output: body.slice(0, 1_500),
        error: `Response from ${url} does not contain ${JSON.stringify(step.expectBody)}`,
      }
    }
    return {
      ok: true,
      output: `HTTP ${response.status} ${method} ${url} (${body.length} chars)${
        step.expectBody ? `; body contains ${JSON.stringify(step.expectBody)}` : ''
      }`,
    }
  }

  if (step.do === 'assertText') {
    const text = step.text ?? step.expectText ?? ''
    if (!text) throw new Error('assertText needs text')
    if (ctx.state.lastHttpBody === undefined) {
      throw new Error('No HTTP response yet; put an http step before assertText')
    }
    const ok = ctx.state.lastHttpBody.includes(text)
    return {
      ok,
      output: ok ? `Found text in HTTP response: ${text}` : `Text not found in HTTP response: ${text}`,
      ...(ok ? {} : { error: `Text not found in HTTP response: ${text}` }),
    }
  }

  if (step.do === 'wait') {
    const url = step.url ?? ctx.state.lastHttpUrl ?? ctx.hints.url
    if (!url) throw new Error('wait needs a url for the http surface')
    const deadline = Date.now() + timeoutOf(step, 10_000)
    let last = ''
    while (Date.now() < deadline) {
      try {
        const response = await fetch(url, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(1_500)]),
        })
        const body = await response.text().catch(() => '')
        const statusOk = step.expectStatus ? response.status === step.expectStatus : response.status < 500
        const bodyOk = step.expectBody ? body.includes(step.expectBody) : true
        if (statusOk && bodyOk) {
          ctx.state.lastHttpBody = body
          ctx.state.lastHttpUrl = url
          return { ok: true, output: `HTTP ${response.status} from ${url}` }
        }
        last = `HTTP ${response.status}`
      } catch (error) {
        last = error instanceof Error ? error.message : String(error)
      }
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 250))
    }
    return { ok: false, output: last, error: `wait timed out for ${url}${last ? ` (${last})` : ''}` }
  }

  throw new Error(`http does not support step ${step.do}`)
}

async function cliStep(step: DriveStep, ctx: AdapterContext): Promise<AdapterStepResult> {
  if (step.do === 'cli') {
    const command = requireString(step.command, 'command')
    const result = await runCommand(
      ctx.root,
      {
        command,
        args: step.args ?? [],
        timeoutMs: timeoutOf(step, 120_000),
      },
      ctx.signal,
    )
    ctx.state.lastStdout = result.output
    const expectedExit = step.expectExit ?? 0
    if (result.exitCode !== expectedExit) {
      return {
        ok: false,
        output: result.output,
        error: `Command exited with ${result.exitCode ?? 'no code'} (expected ${expectedExit})`,
      }
    }
    if (step.expectOutput && !result.output.includes(step.expectOutput)) {
      return {
        ok: false,
        output: result.output,
        error: `Command output does not contain ${JSON.stringify(step.expectOutput)}`,
      }
    }
    return {
      ok: true,
      output: result.output,
    }
  }
  if (step.do === 'assertText') {
    const text = step.text ?? step.expectText ?? ''
    if (!text) throw new Error('assertText needs text')
    if (ctx.state.lastStdout === undefined) {
      throw new Error('No CLI output yet; put a cli step before assertText')
    }
    const ok = ctx.state.lastStdout.includes(text)
    return {
      ok,
      output: ok ? `Found text in CLI output: ${text}` : `Text not found in CLI output: ${text}`,
      ...(ok ? {} : { error: `Text not found in CLI output: ${text}` }),
    }
  }
  throw new Error(`cli does not support step ${step.do}`)
}

function uiaActions(step: DriveStep, action: string): UiaScriptAction[] {
  if (action === 'sequence') {
    const planned = step.actions ?? []
    if (planned.length === 0) throw new Error('uia sequence needs actions')
    return planned.map((entry) => ({ ...entry, action: entry.action }))
  }
  if (action === 'invoke' || action === 'setText') {
    if (!step.name && !step.automationId) throw new Error(`uia ${action} needs name or automationId`)
  }
  if (action === 'keys' && (!step.keys || step.keys.length === 0)) {
    throw new Error('uia keys needs keys, e.g. ["ctrl","v"]')
  }
  if (action === 'paste' && !step.value && !step.text) {
    throw new Error('uia paste needs value (the text to paste)')
  }
  if (
    action === 'click' &&
    (step.x === undefined || step.y === undefined) &&
    (step.xPercent === undefined || step.yPercent === undefined)
  ) {
    throw new Error('uia click needs x/y or xPercent/yPercent')
  }
  return [
    {
      action,
      ...(step.name ? { name: step.name } : {}),
      ...(step.automationId ? { automationId: step.automationId } : {}),
      ...(step.value !== undefined ? { value: step.value } : {}),
      ...(step.text !== undefined ? { text: step.text } : {}),
      ...(step.keys ? { keys: step.keys } : {}),
      ...(step.x !== undefined ? { x: step.x } : {}),
      ...(step.y !== undefined ? { y: step.y } : {}),
      ...(step.xPercent !== undefined ? { xPercent: step.xPercent } : {}),
      ...(step.yPercent !== undefined ? { yPercent: step.yPercent } : {}),
      ...(step.relativeTo ? { relativeTo: step.relativeTo } : {}),
      ...(step.waitMs !== undefined ? { waitMs: step.waitMs } : {}),
    },
  ]
}

/** 把一条脚本结果翻成一行可读文本；模型据此判断这步到底做了什么。 */
function describeUiaResult(entry: Record<string, unknown>): string | null {
  const action = String(entry['action'] ?? '')
  const method = typeof entry['method'] === 'string' ? ` via ${entry['method']}` : ''
  if (action === 'invoke' || action === 'setText') {
    return `${action} ${String(entry['name'] ?? '')}${method}`.trim()
  }
  if (action === 'focus') return `focus${method || ' ok'}`
  if (action === 'click') {
    const space = entry['relativeTo'] === 'screen' ? 'screen' : 'window'
    return `click ${space} (${String(entry['x'] ?? '?')},${String(entry['y'] ?? '?')})`
  }
  if (action === 'keys') {
    const keys = Array.isArray(entry['keys']) ? entry['keys'].map((key) => String(key)) : []
    return `keys ${keys.join('+')}`
  }
  if (action === 'paste') return `paste ${String(entry['chars'] ?? '?')} chars${method || ' via clipboard'}`
  return null
}

async function uiaStep(step: DriveStep, ctx: AdapterContext): Promise<AdapterStepResult> {
  if (step.do === 'uia') {
    const action = step.uiaAction ?? 'read'
    const windowTitle = step.windowTitle ?? ctx.hints.windowTitle
    if (!windowTitle) throw new Error('uia needs windowTitle (or a windowTitle hint)')
    const actions = uiaActions(step, action)
    const payload = { windowTitle, actions }
    const result = await runCommand(
      ctx.root,
      {
        command: 'powershell',
        args: ['-NoProfile', '-STA', '-Command', buildUiaScript(payload)],
        timeoutMs: timeoutOf(step, 30_000),
      },
      ctx.signal,
    )
    if (!result.ok) {
      return { ok: false, output: result.output, error: result.error ?? 'PowerShell UI Automation failed' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(result.output.trim().split(/\r?\n/).at(-1) ?? '')
    } catch {
      return { ok: false, output: result.output, error: 'UI Automation returned non-JSON output' }
    }
    const record = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    if (record['ok'] !== true) {
      return { ok: false, output: result.output, error: String(record['error'] ?? 'UI Automation failed') }
    }
    const results = Array.isArray(record['results'])
      ? (record['results'] as unknown[]).filter(
          (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object',
        )
      : []
    const read = results.find((entry) => entry['action'] === 'read')
    if (read) {
      const elements = Array.isArray(read['elements']) ? read['elements'] : []
      const text = elements
        .map((element) => {
          if (!element || typeof element !== 'object') return ''
          const item = element as Record<string, unknown>
          const name = String(item['name'] ?? '') || '(unnamed)'
          const aid = item['automationId'] ? ` [aid=${String(item['automationId'])}]` : ''
          return `${String(item['type'] ?? '')}: ${name}${aid}`
        })
        .filter(Boolean)
        .join('\n')
      ctx.state.lastUiaText = text
      return { ok: true, output: text || '(no named controls found)' }
    }

    const lines = results
      .map((entry) => describeUiaResult(entry))
      .filter((line): line is string => Boolean(line))
    // 前景没抢到就必须说出来：否则下一步按键静默发给了别的窗口，
    // 而输出看上去像成功了（工作日志会话里就踩过这个）。
    if (record['foreground'] === 'failed') {
      lines.push(
        'foreground: could not bring the window to the front (SetForegroundWindow and AttachThreadInput both failed); keystrokes and clicks may have reached another window',
      )
    }
    const text = lines.join('\n')
    if (!text) throw new Error(`uia ${action} produced no result`)
    ctx.state.lastUiaText = text
    return { ok: true, output: text }
  }

  if (step.do === 'assertText') {
    const text = step.text ?? step.expectText ?? ''
    if (!text) throw new Error('assertText needs text')
    if (ctx.state.lastUiaText === undefined) {
      throw new Error('No UI Automation read yet; put a uia read step before assertText')
    }
    const ok = ctx.state.lastUiaText.includes(text)
    return {
      ok,
      output: ok ? `Found text in accessibility tree: ${text}` : `Text not found in accessibility tree: ${text}`,
      ...(ok ? {} : { error: `Text not found in accessibility tree: ${text}` }),
    }
  }
  throw new Error(`uia does not support step ${step.do}`)
}

function adbArgs(step: DriveStep, args: string[]): string[] {
  return [...(step.serial ? ['-s', step.serial] : []), ...args]
}

async function adbStep(step: DriveStep, ctx: AdapterContext): Promise<AdapterStepResult> {
  if (step.do === 'adb') {
    const action = step.adbAction ?? 'dump'
    const timeoutMs = timeoutOf(step, 20_000)
    if (action === 'dump') {
      const dump = await runCommand(
        ctx.root,
        {
          command: 'adb',
          args: adbArgs(step, ['shell', 'uiautomator', 'dump', '/sdcard/pilot-window.xml']),
          timeoutMs,
        },
        ctx.signal,
      )
      if (dump.exitCode !== 0) {
        return { ok: false, output: dump.output, error: dump.error ?? 'uiautomator dump failed' }
      }
      const read = await runCommand(
        ctx.root,
        {
          command: 'adb',
          args: adbArgs(step, ['exec-out', 'cat', '/sdcard/pilot-window.xml']),
          timeoutMs,
        },
        ctx.signal,
      )
      if (read.exitCode !== 0) {
        return { ok: false, output: read.output, error: read.error ?? 'could not read the dump' }
      }
      ctx.state.lastAdbDump = read.output
      return { ok: true, output: read.output.slice(0, 20_000) }
    }
    if (action === 'tap') {
      if (!Number.isFinite(step.x) || !Number.isFinite(step.y)) {
        throw new Error('adb tap needs x and y')
      }
      const result = await runCommand(
        ctx.root,
        {
          command: 'adb',
          args: adbArgs(step, ['shell', 'input', 'tap', String(Math.round(step.x ?? 0)), String(Math.round(step.y ?? 0))]),
          timeoutMs,
        },
        ctx.signal,
      )
      return {
        ok: result.exitCode === 0,
        output: result.output,
        ...(result.exitCode === 0 ? {} : { error: result.error ?? 'adb tap failed' }),
      }
    }
    if (action === 'text') {
      const text = requireString(step.text, 'text')
      const result = await runCommand(
        ctx.root,
        {
          command: 'adb',
          args: adbArgs(step, ['shell', 'input', 'text', text.replace(/ /g, '%s')]),
          timeoutMs,
        },
        ctx.signal,
      )
      return {
        ok: result.exitCode === 0,
        output: result.output,
        ...(result.exitCode === 0 ? {} : { error: result.error ?? 'adb text failed' }),
      }
    }
    if (action === 'shell') {
      const shell = requireString(step.shell, 'shell')
      const result = await runCommand(
        ctx.root,
        {
          command: 'adb',
          args: adbArgs(step, ['shell', shell]),
          timeoutMs,
        },
        ctx.signal,
      )
      ctx.state.lastAdbDump = result.output
      return {
        ok: result.exitCode === 0,
        output: result.output,
        ...(result.exitCode === 0 ? {} : { error: result.error ?? 'adb shell failed' }),
      }
    }
    throw new Error(`Unknown adb action: ${String(action)}`)
  }

  if (step.do === 'assertText') {
    const text = step.text ?? step.expectText ?? ''
    if (!text) throw new Error('assertText needs text')
    if (ctx.state.lastAdbDump === undefined) {
      throw new Error('No adb dump yet; put an adb dump step before assertText')
    }
    const ok = ctx.state.lastAdbDump.includes(text)
    return {
      ok,
      output: ok ? `Found text in Android UI dump: ${text}` : `Text not found in Android UI dump: ${text}`,
      ...(ok ? {} : { error: `Text not found in Android UI dump: ${text}` }),
    }
  }
  throw new Error(`adb does not support step ${step.do}`)
}

async function screenshotStep(step: DriveStep, ctx: AdapterContext): Promise<AdapterStepResult> {
  if (!ctx.captureScreenshot) throw new Error('Screenshot capture is not available')
  const result = await ctx.captureScreenshot({
    ...(step.windowTitle ?? ctx.hints.windowTitle
      ? { windowTitle: step.windowTitle ?? ctx.hints.windowTitle }
      : {}),
    ...(step.label ? { label: step.label } : {}),
  })
  if (!result.ok) return { ok: false, output: result.output, error: 'Screenshot capture failed' }
  const images = Array.isArray(result.metadata?.['images'])
    ? (result.metadata['images'] as unknown[]).filter(
        (item): item is string => typeof item === 'string' && item.startsWith('data:image/'),
      )
    : []
  return { ok: true, output: result.output, images, surface: 'screenshot' }
}

async function customStep(step: DriveStep, ctx: AdapterContext): Promise<AdapterStepResult> {
  if (!ctx.runDynamicTool) throw new Error('Dynamic tools are not available in this context')
  if (step.do === 'tool') {
    const name = requireString(step.tool, 'tool')
    const result = await ctx.runDynamicTool(name, step.toolArgs ?? {})
    ctx.state.lastToolOutput = result.output
    if (!result.ok) {
      return { ok: false, output: result.output, error: result.error ?? `Tool ${name} failed` }
    }
    if (step.expectText && !result.output.includes(step.expectText)) {
      return {
        ok: false,
        output: result.output,
        error: `Tool ${name} output does not contain ${JSON.stringify(step.expectText)}`,
      }
    }
    return { ok: true, output: result.output }
  }
  if (step.do === 'assertText') {
    const text = step.text ?? step.expectText ?? ''
    if (!text) throw new Error('assertText needs text')
    if (ctx.state.lastToolOutput === undefined) {
      throw new Error('No tool output yet; put a tool step before assertText')
    }
    const ok = ctx.state.lastToolOutput.includes(text)
    return {
      ok,
      output: ok ? `Found text in tool output: ${text}` : `Text not found in tool output: ${text}`,
      ...(ok ? {} : { error: `Text not found in tool output: ${text}` }),
    }
  }
  throw new Error(`custom does not support step ${step.do}`)
}

export async function executeStep(
  surface: DriveSurface,
  step: DriveStep,
  ctx: AdapterContext,
): Promise<AdapterStepResult> {
  // 截图不交给各适配器自己实现：cdp 有页面帧截图，其他表面一律走同一个
  // 桌面窗口截图，这样 uia/http/cli 流程中间也能截图核对。
  if (step.do === 'screenshot' && surface !== 'cdp') return screenshotStep(step, ctx)
  switch (surface) {
    case 'cdp':
      return cdpStep(step, ctx)
    case 'http':
      return httpStep(step, ctx)
    case 'cli':
      return cliStep(step, ctx)
    case 'uia':
      return uiaStep(step, ctx)
    case 'adb':
      return adbStep(step, ctx)
    case 'screenshot':
      return screenshotStep(step, ctx)
    case 'custom':
      return customStep(step, ctx)
    case 'playwright':
      return {
        ok: false,
        output: '',
        error: 'Playwright is a project test runner, not a drive surface; use run_e2e with a spec file.',
      }
    default:
      throw new Error(`Unknown surface: ${String(surface)}`)
  }
}

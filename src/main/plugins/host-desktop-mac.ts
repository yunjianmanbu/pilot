// macOS 远程输入计划：把一次 PluginInputEvent 变成 JXA 的 CGEvent 能直接执行的
// 计划（或「改走剪贴板」）。
//
// 为什么不用 System Events：2026-12-18 在 mac-mini 上实测，Pilot Dev 已有
// 「辅助功能」和「屏幕录制」授权，但 `osascript -e 'tell application "System Events"
// to keystroke …'` 仍返回 exit code -1、stderr 为空（缺「自动化」权限，错误被吞掉）；
// 同一条注入链路里 JXA 的 CGEventPost 能正常送达，所以 macOS 的键盘与鼠标统一走
// CGEvent（只需要辅助功能权限）。
//
// JXA 的 ObjC 桥拿不到 C 枚举常量（$.kCGEventFlagMaskCommand 之类是 undefined，传给
// 函数会变成 0），所以 CGEventType / CGEventFlags 一律写字面量数值。
import type { PluginInputEvent } from './runtime'

/** CGEventFlags */
export const MAC_FLAG_SHIFT = 0x0002_0000
export const MAC_FLAG_CONTROL = 0x0004_0000
export const MAC_FLAG_OPTION = 0x0008_0000
export const MAC_FLAG_COMMAND = 0x0010_0000

/** 一次键盘按键：虚拟键码 + 修饰键 flags。 */
export interface MacKeyStep {
  code: number
  flags: number
}

export type MacInputPlan =
  | { kind: 'mouse'; action: 'move' | 'click'; x: number; y: number; button?: 'left' | 'right' }
  /** 滚轮：先把光标移到位，再发滚动事件；lines 是 CGEvent 的「行」单位（正数向上）。 */
  | { kind: 'scroll'; x: number; y: number; linesX: number; linesY: number }
  | { kind: 'keys'; steps: MacKeyStep[] }
  /** 有字符映射不到键码（中文等）：先把文本放进剪贴板再发 Cmd+V。 */
  | { kind: 'paste'; text: string }

/** 具名键的 macOS 虚拟键码（ANSI US 布局）。 */
const MAC_KEY_CODES: Record<string, number> = {
  enter: 36,
  return: 36,
  tab: 48,
  space: 49,
  backspace: 51,
  delete: 51,
  escape: 53,
  esc: 53,
  arrowleft: 123,
  left: 123,
  arrowright: 124,
  right: 124,
  arrowdown: 125,
  down: 125,
  arrowup: 126,
  up: 126,
  home: 115,
  end: 119,
  pageup: 116,
  pagedown: 121,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
}

/** 可打印字符 → 键码 + 是否需要 Shift（ANSI US 布局）。 */
const MAC_CHAR_KEYS: Record<string, { code: number; shift: boolean }> = {
  a: { code: 0, shift: false },
  s: { code: 1, shift: false },
  d: { code: 2, shift: false },
  f: { code: 3, shift: false },
  h: { code: 4, shift: false },
  g: { code: 5, shift: false },
  z: { code: 6, shift: false },
  x: { code: 7, shift: false },
  c: { code: 8, shift: false },
  v: { code: 9, shift: false },
  b: { code: 11, shift: false },
  q: { code: 12, shift: false },
  w: { code: 13, shift: false },
  e: { code: 14, shift: false },
  r: { code: 15, shift: false },
  y: { code: 16, shift: false },
  t: { code: 17, shift: false },
  '1': { code: 18, shift: false },
  '2': { code: 19, shift: false },
  '3': { code: 20, shift: false },
  '4': { code: 21, shift: false },
  '6': { code: 22, shift: false },
  '5': { code: 23, shift: false },
  '=': { code: 24, shift: false },
  '9': { code: 25, shift: false },
  '7': { code: 26, shift: false },
  '-': { code: 27, shift: false },
  '8': { code: 28, shift: false },
  '0': { code: 29, shift: false },
  ']': { code: 30, shift: false },
  o: { code: 31, shift: false },
  u: { code: 32, shift: false },
  '[': { code: 33, shift: false },
  i: { code: 34, shift: false },
  p: { code: 35, shift: false },
  l: { code: 37, shift: false },
  j: { code: 38, shift: false },
  "'": { code: 39, shift: false },
  k: { code: 40, shift: false },
  ';': { code: 41, shift: false },
  '\\': { code: 42, shift: false },
  ',': { code: 43, shift: false },
  '/': { code: 44, shift: false },
  n: { code: 45, shift: false },
  m: { code: 46, shift: false },
  '.': { code: 47, shift: false },
  ' ': { code: 49, shift: false },
  '`': { code: 50, shift: false },
  '!': { code: 18, shift: true },
  '@': { code: 19, shift: true },
  '#': { code: 20, shift: true },
  $: { code: 21, shift: true },
  '%': { code: 23, shift: true },
  '^': { code: 22, shift: true },
  '&': { code: 26, shift: true },
  '*': { code: 28, shift: true },
  '(': { code: 25, shift: true },
  ')': { code: 29, shift: true },
  _: { code: 27, shift: true },
  '+': { code: 24, shift: true },
  '{': { code: 33, shift: true },
  '}': { code: 30, shift: true },
  '|': { code: 42, shift: true },
  ':': { code: 41, shift: true },
  '"': { code: 39, shift: true },
  '<': { code: 43, shift: true },
  '>': { code: 47, shift: true },
  '?': { code: 44, shift: true },
  '~': { code: 50, shift: true },
}

function charKeyOf(char: string): { code: number; shift: boolean } | null {
  if (char.length !== 1) return null
  const lower = char.toLowerCase()
  if (lower !== char && lower.length === 1) {
    const entry = MAC_CHAR_KEYS[lower]
    return entry ? { code: entry.code, shift: !entry.shift } : null
  }
  return MAC_CHAR_KEYS[char] ?? null
}

function modifierFlags(modifiers: string[]): number {
  let flags = 0
  for (const modifier of modifiers) {
    const lower = modifier.toLowerCase()
    if (lower === 'cmd' || lower === 'command') flags |= MAC_FLAG_COMMAND
    else if (lower === 'ctrl' || lower === 'control') flags |= MAC_FLAG_CONTROL
    else if (lower === 'alt' || lower === 'option') flags |= MAC_FLAG_OPTION
    else if (lower === 'shift') flags |= MAC_FLAG_SHIFT
    else throw new Error(`不认识这个修饰键 ${modifier}`)
  }
  return flags
}

function planKey(key: string): MacInputPlan {
  const parts = key
    .split('+')
    .map((item) => item.trim())
    .filter(Boolean)
  const main = parts[parts.length - 1]
  if (!main) throw new Error('host.input key 需要 key')
  const flags = modifierFlags(parts.slice(0, -1))
  const named = MAC_KEY_CODES[main.toLowerCase()]
  if (named !== undefined) return { kind: 'keys', steps: [{ code: named, flags }] }
  const charKey = charKeyOf(main)
  if (charKey) {
    return {
      kind: 'keys',
      steps: [{ code: charKey.code, flags: flags | (charKey.shift ? MAC_FLAG_SHIFT : 0) }],
    }
  }
  if (main.length === 1) return { kind: 'paste', text: main }
  throw new Error(`不认识这个按键 ${main}`)
}

function planText(text: string): MacInputPlan {
  if (!text) throw new Error('host.input type 需要 text')
  const steps: MacKeyStep[] = []
  for (const char of text) {
    if (char === '\n' || char === '\r') {
      steps.push({ code: 36, flags: 0 })
      continue
    }
    const charKey = charKeyOf(char)
    if (!charKey) return { kind: 'paste', text }
    steps.push({ code: charKey.code, flags: charKey.shift ? MAC_FLAG_SHIFT : 0 })
  }
  return { kind: 'keys', steps }
}

/** 协议里的滚动量是像素（120 = 一格，约 3 行）：换算成 CGEvent 的行数，方向取反。 */
export function scrollLines(px: number | undefined): number {
  if (typeof px !== 'number' || !Number.isFinite(px) || px === 0) return 0
  const raw = Math.round(-px / 40)
  return raw === 0 ? Math.sign(-px) : raw
}

/** 把一次输入事件变成可以交给 MAC_INPUT_SCRIPT 的计划。纯函数，便于测试。 */
export function planMacInput(event: PluginInputEvent): MacInputPlan {
  if (event.action === 'wheel') {
    return {
      kind: 'scroll',
      x: Math.round(event.x ?? 0),
      y: Math.round(event.y ?? 0),
      linesX: scrollLines(event.deltaX),
      linesY: scrollLines(event.deltaY),
    }
  }
  if (event.action === 'move') {
    return {
      kind: 'mouse',
      action: 'move',
      x: Math.round(event.x ?? 0),
      y: Math.round(event.y ?? 0),
    }
  }
  if (event.action === 'click') {
    return {
      kind: 'mouse',
      action: 'click',
      x: Math.round(event.x ?? 0),
      y: Math.round(event.y ?? 0),
      button: event.button === 'right' ? 'right' : 'left',
    }
  }
  if (event.action === 'key') return planKey(event.key ?? '')
  if (event.action === 'type') return planText(event.text ?? '')
  throw new Error(`不支持的输入动作 ${String(event.action)}`)
}

/**
 * JXA 脚本：argv[0] 是 MacInputPlan 的 JSON。
 *
 * 数值常量：mouseMoved=5、leftMouseDown=1、leftMouseUp=2、rightMouseDown=3、
 * rightMouseUp=4；CGMouseButton left=0 / right=1；kCGHIDEventTap=0；
 * kCGScrollEventUnitLine=1。
 */
export const MAC_INPUT_SCRIPT = `
ObjC.import('CoreGraphics')
function postKey(step) {
  var down = $.CGEventCreateKeyboardEvent(null, step.code, true)
  $.CGEventSetFlags(down, step.flags)
  $.CGEventPost(0, down)
  var up = $.CGEventCreateKeyboardEvent(null, step.code, false)
  $.CGEventSetFlags(up, step.flags)
  $.CGEventPost(0, up)
}
function run(argv) {
  var plan = JSON.parse(argv[0])
  if (plan.kind === 'mouse') {
    var point = $.CGPointMake(plan.x, plan.y)
    if (plan.action === 'move') {
      $.CGEventPost(0, $.CGEventCreateMouseEvent(null, 5, point, 0))
      return 'ok'
    }
    var right = plan.button === 'right'
    var button = right ? 1 : 0
    $.CGEventPost(0, $.CGEventCreateMouseEvent(null, 5, point, button))
    delay(0.02)
    $.CGEventPost(0, $.CGEventCreateMouseEvent(null, right ? 3 : 1, point, button))
    delay(0.03)
    $.CGEventPost(0, $.CGEventCreateMouseEvent(null, right ? 4 : 2, point, button))
    return 'ok'
  }
  if (plan.kind === 'scroll') {
    $.CGEventPost(0, $.CGEventCreateMouseEvent(null, 5, $.CGPointMake(plan.x, plan.y), 0))
    delay(0.01)
    // 纵向、横向分两次只带 1 个滚轮量：JXA 对可变参数的桥接更稳。
    if (plan.linesY) $.CGEventPost(0, $.CGEventCreateScrollWheelEvent(null, 1, 1, plan.linesY))
    if (plan.linesX) $.CGEventPost(0, $.CGEventCreateScrollWheelEvent(null, 1, 1, plan.linesX))
    return 'ok'
  }
  if (plan.kind === 'keys') {
    for (var i = 0; i < plan.steps.length; i++) {
      postKey(plan.steps[i])
      if (plan.steps.length > 1) delay(0.008)
    }
    return 'ok'
  }
  throw new Error('unsupported plan ' + plan.kind)
}
`

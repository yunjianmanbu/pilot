import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { readStylesSource } from './helpers/styles-source'
import { setLocale } from '../src/renderer/src/i18n'
import {
  RemoteSshTerminalPanel,
  exitSummary,
  localizeExitReason,
} from '../src/renderer/src/components/RemoteSshTerminalPanel'
import type { EmbeddedTerminalInfo } from '../src/renderer/src/components/RemoteSshTerminalPanel'
import { DIRECT_SSH_LOST_REASON } from '../src/main/remote/embedded-terminal'
import type { RemoteSshFix } from '../src/shared/types'

setLocale('zh-CN')

function terminal(overrides: Partial<EmbeddedTerminalInfo> = {}): EmbeddedTerminalInfo {
  return {
    sessionId: 'term-1',
    hostId: 'host-1',
    hostName: '办公室电脑',
    target: '192.168.1.20',
    port: 2222,
    transport: 'direct',
    ...overrides,
  }
}

function renderTerminal(
  overrides: Partial<EmbeddedTerminalInfo> = {},
  onRunSshFix?: (hostId: string, fix: RemoteSshFix) => void,
): string {
  return renderToStaticMarkup(
    <RemoteSshTerminalPanel
      terminal={terminal(overrides)}
      subscribe={() => () => undefined}
      onClose={() => undefined}
      onRunSshFix={onRunSshFix}
    />,
  )
}

// 渲染后头部应有的字号控件文案（英文词表缺译时回落到中文原文）。
const FONT_UI = ['缩小字号', '放大字号', '终端字号']

describe('RemoteSshTerminalPanel：内嵌远程终端面板', () => {
  it('直连时头部显示机器名、目标端口与「局域网直连」标记，不再有「经中继」', () => {
    const html = renderTerminal()
    expect(html).toContain('远程终端')
    expect(html).toContain('办公室电脑')
    expect(html).toContain('192.168.1.20:2222')
    expect(html).toContain('局域网直连')
    expect(html).not.toContain('经中继')
    expect(html).toContain('关闭终端')
    // xterm 挂载点与浮层都在。
    expect(html).toContain('remote-terminal-body')
    expect(html).toContain('modal-backdrop')
  })

  it('走中继时标记为「经中继」，并在对方没开 SSH 时给出修复按钮', () => {
    const fix: RemoteSshFix = {
      kind: 'open-ssh-settings',
      label: '在对方电脑上开启 SSH',
      platform: 'win32',
    }
    const html = renderTerminal({ transport: 'relay', fix })
    expect(html).toContain('经中继')
    expect(html).not.toContain('局域网直连')
    expect(html).toContain('对方没有开启 SSH，当前经中继逐行执行。')
    expect(html).toContain('在对方电脑上开启 SSH')
  })

  it('中继但没有修复动作时不显示修复条', () => {
    const html = renderTerminal({ transport: 'relay' })
    expect(html).toContain('经中继')
    expect(html).not.toContain('remote-terminal-fix')
  })

  it('头部带字号缩放控件：A− / A+ 与当前字号', () => {
    const html = renderTerminal()
    for (const label of FONT_UI) expect(html).toContain(label)
    expect(html).toContain('A−')
    expect(html).toContain('A+')
  })
})

/** 样式文件里某个选择器的声明体（展开 @import 后的全量 CSS）。 */
function ruleBody(selector: string): string {
  const css = readStylesSource()
  const start = css.indexOf(`${selector} {`)
  if (start < 0) throw new Error(`styles.css 里找不到选择器 ${selector}`)
  const open = css.indexOf('{', start)
  let depth = 0
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === '{') depth += 1
    else if (css[index] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, index)
    }
  }
  throw new Error(`选择器 ${selector} 的样式块没有闭合`)
}

describe('内嵌远程终端浮层的高度约束', () => {
  // 2026-12-18 实测：xterm 的 fit() 按容器高度反推行数，容器高度若由内容决定就会
  // 一路把浮层拉出视口，头部与「关闭终端」按钮跟着滚出屏幕，用户关不掉也退不了。
  it('浮层高度由视口定死，不随终端内容增长', () => {
    const body = ruleBody('.remote-terminal')
    expect(body).toMatch(/\bmax-height\s*:\s*calc\(100vh\s*-\s*44px\)/)
    expect(body).toMatch(/\bheight\s*:\s*min\(760px,\s*calc\(100vh\s*-\s*44px\)\)/)
  })

  it('终端区不在内容方向给最小高度，也不让 flex 基准跟随内容', () => {
    const body = ruleBody('.remote-terminal-body')
    expect(body).toMatch(/\bmin-height\s*:\s*0\b/)
    expect(body).not.toMatch(/\bflex\s*:\s*1\s+1\s+auto\b/)
    expect(body).toMatch(/\bflex\s*:\s*1\s+1\s+0\b/)
  })

  it('遮罩在极端小窗下仍可滚动，头部不会被推到够不着', () => {
    expect(ruleBody('.remote-terminal-backdrop')).toMatch(/\boverflow\s*:\s*auto\b/)
  })

  it('右键菜单浮在遮罩（z-index 100）之上', () => {
    const menu = ruleBody('.remote-terminal-menu')
    expect(menu).toMatch(/position\s*:\s*fixed/)
    const z = Number(/z-index\s*:\s*(\d+)/.exec(menu)?.[1] ?? '0')
    expect(z).toBeGreaterThan(100)
  })

  it('结束条把说明与「重新连接」排在一行', () => {
    const exit = ruleBody('.remote-terminal-exit')
    expect(exit).toMatch(/display\s*:\s*flex/)
    expect(exit).toMatch(/justify-content\s*:\s*space-between/)
  })
})

describe('内嵌远程终端的退出说明随界面语言切换', () => {
  const LOST = 'SSH 连接失败或已断开（请检查对方 SSH 服务与网络后重连）'

  it('主进程直连断开原因与渲染层翻译表用的是同一句原文', () => {
    expect(DIRECT_SSH_LOST_REASON).toBe(LOST)
  })

  it('中文界面原样显示主进程给的中文原因与 exit 代码', () => {
    setLocale('zh-CN')
    expect(localizeExitReason(LOST)).toBe(LOST)
    expect(exitSummary(LOST, 255)).toBe(`${LOST}（exit 255）`)
    expect(exitSummary('已退出', 0)).toBe('已退出')
    expect(exitSummary(undefined, 0)).toBe('会话已结束')
  })

  it('英文界面把直连断开原因、常见原因与 exit 代码翻成英文，未知原因原样保留', () => {
    setLocale('en')
    try {
      expect(localizeExitReason(LOST)).toContain('SSH connection failed or was lost')
      expect(exitSummary(LOST, 255)).toMatch(
        /^SSH connection failed or was lost.*\(exit 255\)$/,
      )
      expect(exitSummary('已退出', 0)).toBe('Exited')
      expect(exitSummary(undefined, 1)).toBe('Connection closed (exit 1)')
      expect(exitSummary('自定义原因', 2)).toBe('自定义原因 (exit 2)')
    } finally {
      setLocale('zh-CN')
    }
  })
})

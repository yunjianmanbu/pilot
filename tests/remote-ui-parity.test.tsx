import './locale-zh.mjs'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RemoteChatView } from '../src/renderer/src/components/RemoteChatView'
import { RemoteHostsGroup } from '../src/renderer/src/components/RemoteHostsGroup'
import type { RemoteHostView, RemoteSessionSummary } from '../src/shared/types'
import { readStylesSource } from './helpers/styles-source'

/**
 * 远程界面与本地界面必须同源。
 *
 * 用户两次反馈「远程执行机下面的任务列表和会话区跟本地不一样」：组件早就复用了
 * 一份，但样式各写了一套数字（远程自己写 940 栏宽、18/20 内边距、14 行距，本地
 * 是 1080 / 26·24·12 / 18；组头按钮远程 22×22、本地 24×24）。数字一旦分散在两
 * 处，改一边就等于改出两套排版。
 *
 * 这里守的不是「某个像素」，而是「远程不再自写宽度/间距，全部走本机那一套类名」。
 */

const NOW = new Date('2026-01-08T10:00:00.000Z').toISOString()

function host(overrides: Partial<RemoteHostView> = {}): RemoteHostView {
  return {
    id: 'host-1',
    deviceId: 'device-1',
    deviceName: '办公室 Mac',
    relayHost: 'wss://relay.example.com:8443',
    addedAt: NOW,
    state: 'online',
    ...overrides,
  }
}

function summary(): RemoteSessionSummary {
  return {
    id: 's-1',
    title: '整理发版清单',
    workspacePath: 'E:\\code\\agent\\manbu-agent-workspace',
    workspaceName: 'manbu-agent-workspace',
    createdAt: NOW,
    updatedAt: NOW,
    running: false,
    paused: false,
    canContinue: false,
  } as RemoteSessionSummary
}

/** 取一条顶层规则的原文；用换行锚定，避免 `.remote-messages` 命中 `-inner`。 */
function rule(selector: string): string {
  const source = readStylesSource()
  const start = source.indexOf(`\n${selector} {`)
  if (start < 0) return ''
  const end = source.indexOf('}', start)
  return source.slice(start, end + 1)
}

describe('远程会话区与本机会话区同源', () => {
  const html = renderToStaticMarkup(
    <RemoteChatView host={host()} sessionId="session-1" onError={() => {}} />,
  )

  it('滚动容器与内层栏宽直接复用本机的 messages-scroll / messages-inner', () => {
    expect(html).toContain('messages-scroll remote-messages')
    expect(html).toContain('messages-inner remote-messages-inner')
  })

  it('会话区根节点直接用本机的 chat-view，不再另写一套底色与布局', () => {
    expect(html).toContain('class="chat-view remote-chat"')
    // 旧规则 `background: var(--page)` 与本机 chat-view 的 accent 光晕 + --bg 是两种底色，
    // 同一条会话在两台电脑上背色就不同。
    expect(rule('.remote-chat')).toBe('')
  })

  it('发送区就是本机那个 composer：外壳、输入框与底部两栏全部同源', () => {
    expect(html).toContain('composer-dock remote-dock')
    expect(html).toContain('composer-main')
    expect(html).toContain('class="composer-input"')
    expect(html).toContain('composer-footer')
    expect(html).toContain('class="composer-send"')
    // 停止按钮只在运行时出现，静态渲染看不到；这里钉住远程不再自己写一份。
    expect(rule('.remote-send')).toBe('')
    // 本机的输入框是 .composer-input，远程再写一个 remote-composer-input 就是第二套字号/圆角。
    expect(html).not.toContain('remote-composer-input')
    expect(html).not.toContain('remote-footnote')
  })

  it('远程不再自己声明栏宽、内边距与行距', () => {
    const messages = rule('.remote-messages')
    expect(messages).not.toMatch(/max-width/)
    expect(messages).not.toMatch(/padding/)
    expect(messages).not.toMatch(/\bgap:/)
    // 旧规则给每个子项写死 940 栏宽，正是「两边栏宽不同」的来源。
    expect(rule('.remote-messages > *')).toBe('')

    const composer = rule('.remote-composer')
    expect(composer).not.toMatch(/max-width/)
    expect(composer).not.toMatch(/padding/)
    expect(composer).not.toMatch(/background/)

    // 本机那个位置是图片/文件/参照按钮，远程只留一行说明；字号与颜色不得另写数字。
    const note = rule('.remote-note')
    expect(note).not.toMatch(/border/)
    expect(note).not.toMatch(/background/)
  })

  it('组头按钮跟随本机的 `.session-group-add` 尺寸，不再单独写 22px', () => {
    const buttons = rule('.remote-group-toggle')
    expect(buttons).not.toMatch(/width: 22px/)
    expect(buttons).not.toMatch(/height: 22px/)
    expect(rule('.remote-section-add')).not.toMatch(/width: 22px/)
  })

  it('远程会话行保留本地那 30px 右内边距，文字右边界与本地对齐', () => {
    // 旧规则把右侧收到 10px（为了让出本机删除按钮的位置），结果同一份会话在
    // 两段列表里的文字右边界差一截。行内本来就没有删除按钮，收窄没有收益。
    expect(rule('.session-item.is-remote .session-main')).toBe('')
  })

  it('远程不在副栏里另写一条身份条：顶栏只有本机那一条', () => {
    expect(html).not.toContain('remote-identity')
    expect(rule('.remote-identity')).toBe('')
    expect(rule('.remote-identity-back')).toBe('')
  })
})

describe('远程执行机块头与本地块头同一套排版', () => {
  it('块头直接套本地的 local-section-head/local-section-toggle，不另写数字', () => {
    const html = renderToStaticMarkup(
      <RemoteHostsGroup
        hosts={[host()]}
        sessions={{ 'host-1': [summary()] }}
        active={null}
        busyId={null}
        forceExpand={false}
        onPair={() => {}}
        onConnect={() => {}}
        onDisconnect={() => {}}
        onRemove={() => {}}
        onSelectSession={() => {}}
      />,
    )
    expect(html).toContain('local-section-head remote-section-head')
    expect(html).toContain('local-section-toggle')
    // 计数与加号直接借用本地那两个类名，尺寸与hover才不会再分叉。
    expect(html).toContain('local-section-count')
    expect(html).toContain('session-group-add remote-section-add')

    // 字号、内边距、计数对齐都来自 .local-section-head，这里不许再声明第二套。
    const head = rule('.remote-section-head')
    expect(head).toBe('')
  })

  it('连接状态点在设备名右侧，设备名与本地工作区名同一条左边缘', () => {
    const html = renderToStaticMarkup(
      <RemoteHostsGroup
        hosts={[host()]}
        sessions={{ 'host-1': [summary()] }}
        active={null}
        busyId={null}
        forceExpand={false}
        onPair={() => {}}
        onConnect={() => {}}
        onDisconnect={() => {}}
        onRemove={() => {}}
        onSelectSession={() => {}}
      />,
    )
    const name = html.indexOf('class="session-group-name"')
    const dot = html.indexOf('remote-dot is-online')
    expect(name).toBeGreaterThan(-1)
    expect(dot).toBeGreaterThan(-1)
    // 点排在名字前面会把设备名整体右移 13px（7px 点 + 6px 间距），
    // 与上面本地工作区名对不齐——这就是两段列表看着不像的地方。
    expect(dot).toBeGreaterThan(name)
  })

  it('块头与上一个本地组之间不留额外的 margin/padding', () => {
    // 本机每个 `.session-group` 自带 `margin-bottom: 7px`。这里再叠 10px
    // margin + 8px padding，远程块头就比本地工作区组「远了一截」。
    const section = rule('.remote-section')
    expect(section).not.toMatch(/margin-top: 10px/)
    expect(section).not.toMatch(/padding-top: 8px/)
    // 分隔线留着（跨机器是真实分段），但换成组头边框那档淡线。
    expect(section).toContain('--sidebar-line-soft')
  })

  it('设备行下面直接排工作区组，不在中间再造一层缩进容器', () => {
    // 「和本地分组样式一致」的根就在这一个容器：`.session-group-items` 自带
    // 9px margin + 13px padding + 1px 左边框。设备层再包一层，工作区组头就比
    // 本地多缩 22px、会话行多缩 44px，而且设备、工作区、会话三级缩进全混在一起。
    expect(rule('.remote-host-body')).not.toMatch(/margin-left/)
    expect(rule('.remote-host-body')).not.toMatch(/padding-left/)
    expect(rule('.remote-host-body')).not.toMatch(/border-left/)
    // 收起时得真收起来：设备那层不叫 items，本地那条 collapsed 规则管不到它。
    expect(rule('.remote-host.collapsed .remote-host-body')).toContain('display: none')
  })
})

describe('远程会话区的外壳与本机同构', () => {
  it('App 里用本机的 .chat-stage 包住 RemoteChatView', () => {
    // 少了 stage 那一层 flex:1 + min-height:0 + position:relative，远程的
    // .chat-view 直接顶在 .main-area 里，正文边缘与滚到底部的回弹范围都和
    // 本机会话差一截——只改 CSS 补不回来，必须是同一层元素结构。
    const source = readFileSync(
      fileURLToPath(new URL('../src/renderer/src/App.tsx', import.meta.url)),
      'utf8',
    )
    const at = source.indexOf('<RemoteChatView')
    expect(at).toBeGreaterThan(-1)
    expect(source.slice(Math.max(0, at - 400), at)).toContain('className="chat-stage"')
  })
})

import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { LocalPermissionsSection } from '../src/renderer/src/components/LocalPermissionsSection'
import type { LocalPermissionItem } from '../src/shared/types'

setLocale('zh-CN')

const items: LocalPermissionItem[] = [
  { id: 'ssh', status: 'missing', canOpen: true },
  { id: 'screen-recording', status: 'ready', canOpen: true },
  { id: 'automation', status: 'unknown', canOpen: true },
  { id: 'notifications', status: 'missing', canOpen: true },
  { id: 'local-network', status: 'unknown', canOpen: false, hint: 'sudo systemctl enable --now ssh' },
  { id: 'full-disk-access', status: 'unknown', canOpen: true },
  { id: 'login-item', status: 'missing', canOpen: true },
]

describe('LocalPermissionsSection：手机连接弹窗里的本机权限与授权', () => {
  it('列出标题、状态、不开启的影响与去开启按钮', () => {
    const html = renderToStaticMarkup(
      <LocalPermissionsSection items={items} busyId="ssh" onOpen={() => {}} />,
    )
    expect(html).toContain('本机权限与授权')
    expect(html).toContain('SSH 服务（远程登录）')
    expect(html).toContain('不开启时，另一台 Pilot 的「打开 SSH 终端」')
    expect(html).toContain('打开 SSH 设置')
    expect(html).toContain('屏幕录制')
    expect(html).toContain('打开屏幕录制设置')
    expect(html).toContain('未开启')
    expect(html).toContain('已就绪')
    expect(html).toContain('需确认')
    expect(html).toContain('系统通知')
    expect(html).toContain('打开通知设置')
  })

  it('完全磁盘访问与开机自启也写明不开启的影响与入口', () => {
    const html = renderToStaticMarkup(
      <LocalPermissionsSection items={items} onOpen={() => {}} />,
    )
    expect(html).toContain('完全磁盘访问（文稿、桌面、下载）')
    expect(html).toContain('会被系统拦下或反复弹窗')
    expect(html).toContain('打开完全磁盘访问设置')
    expect(html).toContain('开机自启（登录项）')
    expect(html).toContain('电脑重启后 Pilot 不会自动启动')
    expect(html).toContain('打开启动项设置')
  })

  it('没有设置页入口的项只显示替代命令，不渲染按钮', () => {
    const html = renderToStaticMarkup(
      <LocalPermissionsSection
        items={[
          {
            id: 'local-network',
            status: 'unknown',
            canOpen: false,
            hint: 'sudo systemctl enable --now ssh',
          },
        ]}
        onOpen={() => {}}
      />,
    )
    expect(html).toContain('sudo systemctl enable --now ssh')
    expect(html).not.toContain('打开网络放行设置')
    expect(html).not.toContain('<button')
  })

  it('正在打开设置页的那一项按钮禁用', () => {
    const html = renderToStaticMarkup(
      <LocalPermissionsSection items={[items[0]!]} busyId="ssh" onOpen={() => {}} />,
    )
    expect(html).toContain('disabled')
  })

  it('显示打开失败或已打开的提示；没有权限项时整块不渲染', () => {
    const withNotice = renderToStaticMarkup(
      <LocalPermissionsSection
        items={[items[0]!]}
        notice="系统没有响应打开设置页的请求"
        onOpen={() => {}}
      />,
    )
    expect(withNotice).toContain('系统没有响应打开设置页的请求')

    expect(
      renderToStaticMarkup(<LocalPermissionsSection items={[]} onOpen={() => {}} />),
    ).toBe('')
  })
})

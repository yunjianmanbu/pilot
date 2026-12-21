import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 网页服务（桌面端托管的网页界面与 `pilot serve`）的标题栏：
 *
 * 1. 浏览器里没有原生最小化/最大化/关闭三颗按钮，标题栏右侧不该留桌面端那
 *    170px 空白——因此 `pilot:bootstrap` 对 web 渲染面必须返回 `server` 宿主，
 *    不能只看 `app.pilotHost`（桌面进程里它不存在）。
 * 2. 网页端缺原生最大化键，顶栏最右要有一颗全屏/退出全屏按钮。
 */
const root = join(__dirname, '..')
const read = (...parts: string[]): string => readFileSync(join(root, ...parts), 'utf8')

const settings = read('src', 'main', 'ipc', 'settings.ts')
const app = read('src', 'renderer', 'src', 'App.tsx')
const localeEn = read('src', 'renderer', 'src', 'locale-en.ts')
const tokens = read('src', 'renderer', 'src', 'styles', '01-tokens-base-shell.css')

describe('网页服务标题栏', () => {
  it('web 渲染面（桌面端托管的网页服务）也返回 server 宿主', () => {
    expect(settings).toContain('ctx.rendererSurface === "web"')
    expect(settings).toMatch(
      /host:[\s\S]{0,200}?"server"[\s\S]{0,40}?"desktop"/,
    )
  })

  it('server 宿主的标题栏收回 170px 原生按钮留白', () => {
    const rule = tokens.slice(
      tokens.indexOf(".app[data-host='server'] .titlebar"),
      tokens.indexOf('}', tokens.indexOf(".app[data-host='server'] .titlebar")),
    )
    expect(rule).toContain('padding-right: 18px;')
  })

  it('网页端标题栏最右有全屏按钮，并接到 toggleFullscreen', () => {
    const actions = app.slice(
      app.indexOf('className="titlebar-actions"'),
      app.indexOf('className="app-shell"'),
    )
    expect(actions).toContain('titlebar-fullscreen')
    expect(actions).toContain('onClick={toggleFullscreen}')
    expect(actions).toContain('host === "server" ?')
    // 按钮在设置图标之后：设置是这一组的最后一颗，全屏按钮排在它右侧。
    expect(actions.indexOf('titlebar-fullscreen')).toBeGreaterThan(
      actions.indexOf('<SettingsIcon'),
    )
    expect(app).toContain('CollapseIcon,')
    expect(app).toContain('ExpandIcon,')
  })

  it('英文文案覆盖全屏按钮的两个标签', () => {
    expect(localeEn).toContain('"全屏": "Full screen"')
    expect(localeEn).toContain('"退出全屏": "Exit full screen"')
  })
})

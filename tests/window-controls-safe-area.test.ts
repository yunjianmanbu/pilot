import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 浮层不许压住窗口原生按钮。
 *
 * 主窗口是 `titleBarStyle: 'hidden'` + `titleBarOverlay`（`src/main/window-tray.ts`
 * 的 `height: 38`）：最小化/最大化/关闭三颗按钮由系统直接画在网页内容之上，
 * 网页里的 z-index 拉多高都盖不住，点击也先被判给系统。
 *
 * 曾经的故障：图片灯箱 `inset: 0` 铺到最顶，它的关闭按钮在 `top: 14px;
 * right: 16px`，正好落在原生「关闭」下面——用户点「关闭预览」，实际关掉的是
 * 整个 Pilot。图表整窗预览的遮罩同理，点空白处关预览会点中系统按钮。
 *
 * 所以这两层必须从 `--window-controls-height` 的下沿开始，而这个变量只在
 * 主窗口（`html[data-host='desktop']`）下非零：文档窗、超级窗、浏览器里的
 * 网页端都没有那层覆盖，铺满才是对的。
 */
const root = path.join(__dirname, '..')
const read = (...parts: string[]): string =>
  readFileSync(path.join(root, ...parts), 'utf8')

const tokens = read('src', 'renderer', 'src', 'styles', '01-tokens-base-shell.css')
const filesPreview = read(
  'src',
  'renderer',
  'src',
  'styles',
  '07-files-preview.css',
)
const composer = read(
  'src',
  'renderer',
  'src',
  'styles',
  '03-markdown-composer.css',
)
const appearance = read(
  'src',
  'renderer',
  'src',
  'styles',
  '05-appearance-companion.css',
)
const app = read('src', 'renderer', 'src', 'App.tsx')
const windowTray = read('src', 'main', 'window-tray.ts')

/** 取某个选择器那一整条规则体，找不到就空串。 */
function rule(css: string, selector: string): string {
  // 用「选择器 + 紧跟的 `{`」定位，而不是 indexOf：选择器名也可能出现在注释里
  // （变量定义处就引用了 `html[data-host='desktop']`），那样会取到别的规则体。
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`${escaped}\\s*\\{`).exec(css)
  if (!match) return ''
  const open = match.index + match[0].length - 1
  const close = css.indexOf('}', open)
  return css.slice(open + 1, close)
}

describe('浮层让开窗口原生按钮', () => {
  it('变量默认 0，只在桌面主窗口下取 38px', () => {
    expect(tokens).toContain('--window-controls-height: 0px;')
    expect(rule(tokens, "html[data-host='desktop']")).toContain(
      '--window-controls-height: 38px;',
    )
    // 与主进程的 titleBarOverlay.height 必须同一个数，改一处就得改另一处。
    expect(windowTray).toContain('titleBarOverlay: { ...palette, height: 38 }')
  })

  it('渲染层真的把 host 写到 html 上，变量才有生效条件', () => {
    expect(app).toContain('document.documentElement.dataset["host"] = host;')
  })

  it('图片灯箱从按钮下沿开始，关闭按钮不再落进按钮区', () => {
    const lightbox = rule(filesPreview, '.image-lightbox')
    expect(lightbox).toContain('top: var(--window-controls-height);')
    // 一旦有人改回 `inset: 0`，缩写的 top 会把上面的声明覆盖掉。
    expect(lightbox).not.toContain('inset: 0;')

    const close = rule(filesPreview, '.image-lightbox-close')
    expect(close).toContain('top: calc(var(--window-controls-height) + 14px);')
    expect(close).not.toMatch(/^\s*top: 14px;/)
  })

  it('二维码放大层同样从按钮下沿开始', () => {
    const qr = rule(appearance, '.companion-qr-zoom')
    expect(qr).toContain('top: var(--window-controls-height);')
    expect(qr).not.toContain('inset: 0;')
  })

  it('右上角：标题栏右侧留白按 WCO 实际宽度算，只留与图标组相同的 2px gap', () => {
    // 写死 170px 时，138px 的原生控件之外多出 32px 空白，设置按钮和最小化
    // 之间像隔了一组。改为 100% - env(titlebar-area-width) + 2px。
    const titlebar = rule(tokens, '.titlebar')
    expect(titlebar).toContain(
      'padding-right: calc(100% - env(titlebar-area-width, calc(100% - 168px)) + 2px);',
    )
    // 图标组内每个按钮之间的间距也是 2px：两边同一个数，整排才均匀。
    expect(rule(tokens, '.titlebar-actions')).toContain('gap: 2px;')
    // 不支持 env 的解析器回退到原来的 170px 留白（不把设置按钮压到控件下面）。
    expect(titlebar).toContain('padding: 0 170px 0 18px;')
  })

  it('铃铛按钮与图标按钮同宽：无角标时也是 26px，图标间距才与其他按钮一致', () => {
    const selfCheck = read(
      'src',
      'renderer',
      'src',
      'styles',
      '10-plugins-self-check.css',
    )
    const bell = rule(selfCheck, '.quality-bell-button')
    expect(bell).toContain('padding: 0 4px;')
    expect(bell).toContain('min-width: 26px;')
  })

  it('图表整窗预览的遮罩同样让位，且特异性压得过 .modal-backdrop 的 inset: 0', () => {
    const backdrop = rule(composer, '.modal-backdrop.diagram-zoom-backdrop')
    expect(backdrop).toContain('top: var(--window-controls-height);')
    // 选择器写成单个类会被后加载的 `.modal-backdrop { inset: 0 }` 盖回去。
    expect(composer).not.toMatch(/^\.diagram-zoom-backdrop \{/m)
    // 面板高度上限也要减去让出的这一条，否则内容底部会被裁掉 38px。
    expect(rule(composer, '.diagram-zoom-panel')).toContain(
      'calc(100vh - var(--window-controls-height) - 110px)',
    )
  })
})

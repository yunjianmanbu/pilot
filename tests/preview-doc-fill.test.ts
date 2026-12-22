import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 文档预览的底色要铺满整份文档，不能被 flex 压成一屏高。
 *
 * 故障：`.preview-surface` 是 `display:flex; flex-direction:column; overflow:auto`
 * 的滚动容器，`.preview-doc` 设了 `min-height: 100%`。百分比 min-height 覆盖了
 * flex 子项默认的 `min-height: auto`，于是长文档被 flex-shrink 压到容器高度，
 * 背景 `--bg-elev`（#1f232a）只铺一屏，下面的正文露在 `.preview-surface` 的
 * `--code-bg`（#121419）上——滚动一屏左右就会出现一条横向色差带。
 *
 * 回归约束：`.preview-doc` 必须声明不收缩（`flex: 0 0 auto` 或 `flex-shrink: 0`）。
 */
const root = path.join(__dirname, '..')
const css = readFileSync(
  path.join(root, 'src', 'renderer', 'src', 'styles', '07-files-preview.css'),
  'utf8',
)

/** 取某个选择器紧跟的那条规则体；找不到返回空串。 */
function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{`).exec(source)
  if (!match) return ''
  const open = match.index + match[0].length - 1
  const close = source.indexOf('}', open)
  return source.slice(open + 1, close)
}

describe('文档预览底色铺满', () => {
  const body = ruleBody(css, '.preview-doc')

  it('.preview-doc 规则存在并保有背景色与一屏下限', () => {
    expect(body).toContain('background: var(--bg-elev)')
    expect(body).toContain('min-height: 100%')
  })

  it('.preview-doc 不参与 flex 收缩（否则长文档只铺一屏背景）', () => {
    const noShrink =
      /flex\s*:\s*0\s+0\s+auto\s*;/.test(body) ||
      /flex-shrink\s*:\s*0\s*;/.test(body) ||
      /flex\s*:\s*none\s*;/.test(body)
    expect(noShrink).toBe(true)
  })
})

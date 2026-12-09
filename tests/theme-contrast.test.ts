import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Contrast guard for the desktop palette.
 *
 * The stylesheet cascades `:root` (dark) → `[data-theme='light']`, so a theme
 * is the merge of those two blocks. There are no accent presets any more:
 * every theme-dependent token is defined in one of those blocks. This test
 * rebuilds the merge for both themes and checks text tokens against every
 * surface they can land on.
 *
 * Hover surfaces (`--panel-hover`, `--sidebar-hover`, `--sidebar-field-hover`)
 * are excluded: they only colour interactive rows for the duration of a hover,
 * and holding them to 4.5:1 would leave no room between `--faint` and `--muted`.
 * Gradients, rings and glows are not text and are not checked either.
 */
import { readStylesSource } from './helpers/styles-source'

const CSS = readStylesSource()

type Variables = Record<string, string>

/** Collect the custom properties of every top-level rule block. */
function blocks(css: string): Map<string, Variables> {
  const found = new Map<string, Variables>()
  // Comments are stripped first: `[^{}]*` spans newlines, so without this the
  // doc comment above `:root` would be glued onto the selector.
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const pattern = /(?:^|\n)[ \t]*([^@\n{}][^\n{}]*)\{([^}]*)\}/g
  for (const match of source.matchAll(pattern)) {
    const selector = (match[1] ?? '').trim()
    const body = match[2] ?? ''
    const vars: Variables = {}
    for (const declaration of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      vars[declaration[1] ?? ''] = (declaration[2] ?? '').trim()
    }
    if (Object.keys(vars).length > 0) found.set(selector, vars)
  }
  return found
}

const rules = blocks(CSS)

function rule(selector: string): Variables {
  const vars = rules.get(selector)
  if (!vars) throw new Error(`styles.css 里找不到选择器 ${selector}`)
  return vars
}

const ACCENTS: string[] = []

/** Palette for one mode, merged in cascade order. */
function palette(mode: 'dark' | 'light'): Variables {
  const merged: Variables = { ...rule(':root') }
  if (mode === 'light') Object.assign(merged, rule(":root[data-theme='light']"))
  return merged
}

/** `#rgb` or `#rrggbb` to channels. Alpha and `color-mix()` are rejected. */
function channels(value: string): [number, number, number] {
  const match = /^#([0-9a-f]{6})$/i.exec(value.trim()) ?? /^#([0-9a-f]{3})$/i.exec(value.trim())
  if (!match) throw new Error(`不是纯色值：${value}`)
  const digits = match[1] ?? ''
  const full =
    digits.length === 3
      ? [...digits].map((c) => c + c).join('')
      : digits
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ]
}

function luminance(value: string): number {
  const [r, g, b] = channels(value).map((channel) => {
    const c = channel / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrast(foreground: string, background: string): number {
  const a = luminance(foreground)
  const b = luminance(background)
  const [light, dark] = a > b ? [a, b] : [b, a]
  return (light + 0.05) / (dark + 0.05)
}

const SURFACES = [
  '--bg',
  '--page',
  '--bg-elev',
  '--panel',
  '--panel-2',
  '--panel-3',
  '--surface',
]

/** Minimum ratio per text token; `--text` is body copy and gets more room. */
const TEXT_TOKENS: Array<{ token: string; min: number }> = [
  { token: '--text', min: 7 },
  { token: '--text-soft', min: 4.5 },
  { token: '--muted', min: 4.5 },
  { token: '--faint', min: 4.5 },
]

describe('desktop palette contrast', () => {
  for (const mode of ['dark', 'light'] as const) {
    it(`${mode} theme keeps text readable on every surface`, () => {
      const vars = palette(mode)
      const failures: string[] = []
      for (const { token, min } of TEXT_TOKENS) {
        const foreground = vars[token]
        if (!foreground) throw new Error(`${mode} 缺少 ${token}`)
        for (const surface of SURFACES) {
          const background = vars[surface]
          if (!background) throw new Error(`${mode} 缺少 ${surface}`)
          const ratio = contrast(foreground, background)
          if (ratio < min) {
            failures.push(
              `${token} ${foreground} on ${surface} ${background} = ${ratio.toFixed(2)}:1 (需要 ${min}:1)`,
            )
          }
        }
      }
      expect(failures, `\n${failures.join('\n')}\n`).toEqual([])
    })
  }
})

/** Alpha of an `rgba(...)` value; `0.06` in `rgba(255, 255, 255, 0.06)`. */
function alpha(value: string): number {
  const match = /rgba?\([^)]*?([01]?\.?\d+)\s*\)/.exec(value.trim())
  if (!match) throw new Error(`不是带透明度的颜色：${value}`)
  const parsed = Number(match[1])
  if (!Number.isFinite(parsed) || parsed > 1) throw new Error(`透明度解析失败：${value}`)
  return parsed
}

/** Largest per-channel difference of two `#rrggbb` colors, on a 0-255 scale. */
function channelDistance(left: string, right: string): number {
  const a = channels(left)
  const b = channels(right)
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]))
}

/**
 * Layering guard for the three background tiers.
 *
 * `--page` is the canvas the app paints first, `--surface` is anything that
 * floats above the cards (modal, drawer, toast, menu) and `--hover` is the
 * translucent wash interactive rows get. If a later edit flattens any tier the
 * UI still renders, it just stops being legible as a hierarchy, which is why
 * this is asserted instead of eyeballed.
 */
describe('desktop background tiers', () => {
  const REQUIRED = [
    '--page',
    '--surface',
    '--surface-border',
    '--float-shadow',
    '--scrim',
    '--hover',
    '--hover-strong',
  ]

  for (const mode of ['dark', 'light'] as const) {
    it(`${mode} theme defines every background tier`, () => {
      const vars = palette(mode)
      const missing = REQUIRED.filter((token) => !vars[token])
      expect(missing, `${mode} 缺少 ${missing.join('、')}`).toEqual([])
    })

    it(`${mode} theme separates page, card and floating surface`, () => {
      const vars = palette(mode)
      // 用通道差（0-255）而不是感知亮度：这几档色值都挤在近黑/近白端，
      // 线性亮度会把 #0d0d0d 与 #131313 的差别抹成 0.00x，断言失去意义。
      const page = channelDistance(vars['--page'] as string, vars['--panel'] as string)
      const floatFromPage = channelDistance(vars['--surface'] as string, vars['--page'] as string)
      const floatFromCard = channelDistance(
        vars['--surface'] as string,
        vars['--panel-2'] as string,
      )

      // 页面底色不能和卡片同色：浅色下就是白卡压白底，卡片整个消失。
      // 深色端要求更宽：近黑背景里 6 级通道差肉眼几乎分不出层级。
      const layerMin = mode === 'dark' ? 14 : 6
      expect(page, `${mode} 的 --page 与 --panel 太接近（${vars['--page']}）`).toBeGreaterThanOrEqual(
        layerMin,
      )
      // 弹窗必须能从画布里跳出来，否则只靠阴影在浅色下几乎看不见。
      expect(
        floatFromPage,
        `${mode} 的 --surface 与 --page 太接近，弹窗没有边界`,
      ).toBeGreaterThanOrEqual(layerMin)
      // 弹窗内部的输入框/行不能和弹窗同色，否则没有层次。
      expect(floatFromCard, `${mode} 的 --surface 与 --panel-2 同色，弹窗内部没有层次`)
        .toBeGreaterThanOrEqual(2)

      // 卡片、面板和按钮不再画边线，层级只靠底色差；边框 token 保持透明。
      for (const token of ['--border', '--border-strong', '--surface-border']) {
        expect(vars[token], `${mode} 的 ${token} 应保持透明，卡片和按钮改用色差分层`).toBe(
          'transparent',
        )
      }
    })

    it(`${mode} theme keeps hover subtle but visible`, () => {
      const vars = palette(mode)
      const base = alpha(vars['--hover'] as string)
      const strong = alpha(vars['--hover-strong'] as string)
      expect(base, `${mode} --hover 太淡`).toBeGreaterThanOrEqual(0.03)
      expect(base, `${mode} --hover 太重`).toBeLessThanOrEqual(0.1)
      expect(strong, `${mode} --hover-strong 需要比 --hover 明显`).toBeGreaterThan(base)
      expect(strong, `${mode} --hover-strong 太重`).toBeLessThanOrEqual(0.14)
    })
  }
})

/**
 * Accent contrast guard.
 *
 * `--accent` 有两个互相矛盾的用途：它既当强调文字色（`color: var(--accent)`，
 * 标签、链接、选中态图标），又当实心按钮的底色（配 `--accent-ink` 或纯白字）。
 * 任何一边掉到 4.5:1 以下，字就直接读不清。早期强调色是中性灰 `#d0d2da`，
 * 两端都轻松达标却没任何色彩；换成品牌青绿后对比度才真正开始吃紧 ——
 * 浅色档落在 `--page`（#e3e5ea）上时一度只有 3.96:1。这条断言就是那次回归的钉子。
 */
describe('accent contrast', () => {
  for (const mode of ['dark', 'light'] as const) {
    it(`${mode}: --accent stays readable as text on every surface`, () => {
      const vars = palette(mode)
      const failures: string[] = []
      for (const surface of SURFACES) {
        const foreground = vars['--accent'] as string
        const background = vars[surface] as string
        const value = contrast(foreground, background)
        if (value < 4.5) {
          failures.push(`--accent ${foreground} on ${surface} ${background} = ${value.toFixed(2)}:1`)
        }
      }
      expect(failures, `\n${failures.join('\n')}\n`).toEqual([])
    })

    it(`${mode}: solid accent fills keep their label readable`, () => {
      const vars = palette(mode)
      // 主按钮（.button.primary）是 accent 底 + accent-ink 字；侧栏主 CTA 是
      // 渐变底（from → to）+ sidebar-primary-ink 字，两端都要够，否则渐变
      // 的一端就成了看不见的字。
      const ink = vars['--accent-ink'] as string
      const fill = vars['--accent'] as string
      expect(contrast(ink, fill), `${mode} 的实心强调色按钮文字读不清`).toBeGreaterThanOrEqual(4.5)
      for (const stop of ['--sidebar-primary-from', '--sidebar-primary-to']) {
        expect(
          contrast(vars['--sidebar-primary-ink'] as string, vars[stop] as string),
          `${mode} 的 ${stop} 上主 CTA 文字读不清`,
        ).toBeGreaterThanOrEqual(4.5)
      }
    })
  }
})

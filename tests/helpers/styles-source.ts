import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * `src/renderer/src/styles.css` 的绝对路径。
 *
 * 样式已按域拆到同目录的 `styles/*.css`，`styles.css` 现在只有一串按顺序的
 * `@import`。凡是「逐条比对源码」的测试（主题色对比度、字号乘数、减少动效、
 * 图标配色）都必须经过 {@link readStylesSource} 读展开后的全量 CSS，
 * 直接 `readFileSync(styles.css)` 只会看到十几行 import，断言会全部落空。
 */
export const STYLES_PATH = fileURLToPath(new URL('../../src/renderer/src/styles.css', import.meta.url))

const IMPORT = /@import\s+['"]([^'"]+)['"]\s*;/g

/** 读懂一段 CSS 里的 @import，按出现顺序递归展开；环与重复引用各只展开一次。 */
export function readStylesSource(path = STYLES_PATH, seen = new Set<string>()): string {
  const full = resolve(path)
  if (seen.has(full)) return ''
  seen.add(full)

  const source = readFileSync(full, 'utf8')
  let out = ''
  let last = 0
  for (const match of source.matchAll(IMPORT)) {
    out += source.slice(last, match.index)
    out += readStylesSource(resolve(dirname(full), match[1] as string), seen)
    last = (match.index ?? 0) + match[0].length
  }
  out += source.slice(last)
  return out
}

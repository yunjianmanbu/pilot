import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * 找 `scripts/<name>` 的绝对路径：从本文件所在目录向上逐级探测。
 *
 * 两种布局都要成立：主仓库里脚本在 `<root>/pilot/scripts/`（测试在
 * `<root>/pilot/pilot/tests/`，上溯两级），拆出去的独立仓库里脚本在
 * `<repo>/scripts/`（测试在 `<repo>/tests/`，上溯一级）。写死任何一组级数
 * 都只会在一种布局里命中，另一种直接 `找不到 xxx.mjs`——CI 上一次红了九组用例
 * 就是这么来的，而失败信息看着像脚本丢了，实际路径级数不对。
 *
 * 逐级探测也顺带覆盖了 `pilot/pilot/scripts/`（打包辅助脚本）这类同名目录：
 * 只按文件名命中，撞不到别的脚本。
 */
export function findScript(name: string): string {
  const tried: string[] = []
  let dir = here
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = resolve(dir, 'scripts', name)
    tried.push(candidate)
    if (existsSync(candidate)) return candidate
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  throw new Error(`找不到 scripts/${name}，试过：${tried.join(' | ')}`)
}

/** 找某脚本所在的 `scripts/` 目录（需要整目录搬运源码的测试用）。 */
export function findScriptsDir(name: string): string {
  return dirname(findScript(name))
}

#!/usr/bin/env node
/**
 * 生成随安装包发放的内置插件副本（`build/builtin-plugins/`）。
 *
 * 为什么要有这个脚本：内网穿透（port-forward）与远程桌面（remote-desktop）目前
 * 只在开发版发放，产品化版不开放。`electron-builder.yml` 的 extraResources 只
 * 引用 `build/builtin-plugins` 这一个目录，由本脚本按模式决定里面放什么：
 *
 *   模式                             调用方                            内容
 *   默认（含开发版专属）             package-dev / self-build / dev   全部插件（含 dev-only）
 *   --product                        package:dir|win|mac|mas|linux    剔除 dev-only 清单里的插件
 *
 * 名单只有一份：`src/shared/dev-only-plugins.json`。主进程的
 * `src/main/plugins/dev-only-gate.ts` 用同一份名单再挡一遍（不展示、不加载、
 * 装不上），所以即便目录误装进产品包，界面与运行期也不会放出这两个插件。
 *
 * 用法（在 pilot/pilot 下）：
 *   node scripts/prepare-builtin-plugins.mjs              # 开发版：全量
 *   node scripts/prepare-builtin-plugins.mjs --product    # 产品化版：剔除 dev-only
 *
 * 退出码：0 = 已写出 build/builtin-plugins；1 = 源目录或清单读不到。
 */
import { cp, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = join(clientDir, 'builtin-plugins')
const target = join(clientDir, 'build', 'builtin-plugins')
const listFile = join(clientDir, 'src', 'shared', 'dev-only-plugins.json')
const product = process.argv.slice(2).includes('--product')

try {
  const devOnly = new Set(JSON.parse(await readFile(listFile, 'utf8')).plugins ?? [])
  const names = (await readdir(source, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort()
  const dropped = names.filter((name) => devOnly.has(name))
  const keep = product ? names.filter((name) => !devOnly.has(name)) : names

  await rm(target, { recursive: true, force: true })
  await mkdir(target, { recursive: true })
  for (const name of keep) {
    await cp(join(source, name), join(target, name), { recursive: true })
  }

  console.log(
    `✓ 内置插件副本 build/builtin-plugins：${keep.join(', ') || '（空）'}（${product ? '产品化版' : '开发版'}，${keep.length} 个）`,
  )
  if (product) {
    console.log(`  不随产品化版发放：${dropped.join(', ') || '（无）'}`)
  }
} catch (err) {
  console.error(`✗ 准备内置插件副本失败：${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

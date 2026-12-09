#!/usr/bin/env node
/**
 * 生成 electron-builder 打进安装包的「自身源码副本」（`build/self-source/`）。
 *
 * 为什么要有这个脚本：安装版要能编辑、测试、重建自己，就得带一份可构建的
 * 源码。但这份源码只对**开发版**有意义——产品化版发出去之后，用户要的是
 * 一个能跑的应用，不是 14 MB 的 TypeScript 原文件。所以「带不带源码」收敛成
 * 一个开关，由本脚本按模式决定 `build/self-source/` 里放什么：
 *
 *   模式                  调用方                         build/self-source/ 内容
 *   --with-source（默认）  package:dev / self-build     完整源码树（src/tests/scripts/…）
 *   --no-source            package:dir|win|mac|linux    只有一份 README 说明
 *
 * `electron-builder.yml` 的 extraResources 只引用这一个目录（`to: source`），
 * 于是同一份打包配置既能出开发包也能出产品包，不存在「改完忘改回来」的路径。
 * 两种模式都会写 `build/self-source-git.json`：产品版虽然不带源码，但自升级
 * 仍需要知道官方仓库地址才能把基线拉到 userData。
 *
 * 用法（在 pilot/pilot 下）：
 *   node scripts/prepare-self-source.mjs               带源码（开发版 / 自建版）
 *   node scripts/prepare-self-source.mjs --no-source   不带源码（产品化版）
 *   node scripts/prepare-self-source.mjs --help
 *
 * 退出码：0 = 目录就绪；1 = 源目录缺失或复制失败；2 = 用法错误。
 */
import { execFileSync } from 'node:child_process'
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outputDir = join(clientDir, 'build', 'self-source')

const USAGE = `用法: node scripts/prepare-self-source.mjs [--with-source | --no-source]

  --with-source  把完整源码树复制进 build/self-source（开发版安装包用，默认）
  --no-source    只放一份 README 占位，产品化安装包因此不含任何源码
  --help         显示这段说明`

/** 打包后要能 `pnpm build` 跟着改的最小源码树；与 electron-builder.yml 的 to: source 对应。 */
const SOURCE_ENTRIES = [
  'src',
  'tests',
  'companion',
  'scripts',
  'builtin-tools',
  'SELF.md',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'electron.vite.config.ts',
  'electron-builder.yml',
  'tsconfig.node.json',
  'tsconfig.web.json',
]

/** 源码树里的 build/ 资源：图标与 NSIS 脚本，重打包时 electron-builder 要读。 */
const SOURCE_BUILD_FILES = ['icon.ico', 'icon.png', 'icon-dev.ico', 'icon-dev.png', 'installer.nsh']

const PLACEHOLDER = `# 这个安装包不带 Pilot 源码

产品化版本不内置源码，只带编译产物。自升级、个人版本等功能会用打包时记下的
官方仓库地址（\`self-source-git.json\`）把源码拉到 userData，或由你指定本地目录。

This product build ships no source tree. Pilot can still fetch its official
repository (see \`self-source-git.json\`) into userData when you ask it to, or
use a local checkout you point it at. Development builds (Pilot Dev) do include
the full source.
`

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE)
  process.exit(0)
}
const unknown = args.filter((arg) => arg !== '--with-source' && arg !== '--no-source')
if (unknown.length > 0) {
  console.error(`未知参数：${unknown.join(' ')}\n\n${USAGE}\n`)
  process.exit(2)
}
const withSource = !args.includes('--no-source')

function git(args, cwd) {
  const result = execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return result.trim()
}

/** Empty when the build happens outside a checkout: the user fills it in later. */
function provenance() {
  try {
    const top = git(['rev-parse', '--show-toplevel'], clientDir)
    const gitPath = relative(top, clientDir).split(sep).join('/')
    let gitUrl = ''
    try {
      gitUrl = git(['remote', 'get-url', 'origin'], top)
    } catch {
      gitUrl = ''
    }
    let gitRef = 'main'
    try {
      gitRef = git(['rev-parse', '--abbrev-ref', 'HEAD'], top) || 'main'
    } catch {
      gitRef = 'main'
    }
    return { gitUrl, gitRef, gitPath }
  } catch {
    return { gitUrl: '', gitRef: 'main', gitPath: '' }
  }
}

async function requirePath(path, label) {
  try {
    await stat(path)
  } catch {
    console.error(`✗ 找不到 ${label}（${path}）；源码副本无法生成。`)
    process.exit(1)
  }
}

// 每次重建，避免上一次 --with-source 留下的源码被这一次 --no-source 带出去。
await rm(outputDir, { recursive: true, force: true })
await mkdir(outputDir, { recursive: true })

if (withSource) {
  for (const entry of SOURCE_ENTRIES) {
    const from = join(clientDir, entry)
    await requirePath(from, entry)
    await cp(from, join(outputDir, entry), { recursive: true, force: true })
  }
  await mkdir(join(outputDir, 'build'), { recursive: true })
  for (const file of SOURCE_BUILD_FILES) {
    const from = join(clientDir, 'build', file)
    await requirePath(from, `build/${file}`)
    await cp(from, join(outputDir, 'build', file), { force: true })
  }
  const pkg = await readFile(join(clientDir, 'package.json'), 'utf8')
  await writeFile(join(outputDir, 'package.json'), pkg)
  // 旧路径保留：scripts/self-build.mjs 与 personal/tree.ts 的指纹/排除清单还认它。
  await writeFile(join(clientDir, 'build', 'self-source-package.json'), pkg)
  console.log(`✓ 已生成带源码的副本 ${relative(clientDir, outputDir)}（${SOURCE_ENTRIES.length} 项）`)
} else {
  await writeFile(join(outputDir, 'README.md'), PLACEHOLDER)
  console.log('✓ 产品版：build/self-source 只放说明，安装包不含源码')
}

// 产品版也写这份：自升级靠它知道官方仓库地址，与是否内置源码无关。
const info = provenance()
const gitTarget = join(clientDir, 'build', 'self-source-git.json')
await writeFile(gitTarget, `${JSON.stringify(info, null, 2)}\n`)
console.log(
  info.gitUrl
    ? `✓ 官方源码来源：${info.gitUrl}${info.gitPath ? ` (${info.gitPath})` : ''} @ ${info.gitRef}`
    : '· 当前目录不在 git 仓库里，安装版需要用户自行填写官方 git 地址',
)

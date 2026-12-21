/**
 * 保存后自动格式化（save-time formatting）。
 *
 * 目标：模型刚写下的代码文件直接符合项目已有的 prettier 规则，省掉「写完再跑一遍
 * `prettier --write`、发现一堆格式 diff 又改一遍」的往返。只在项目**自己**声明了
 * prettier（配置文件、package.json 的 prettier 字段或依赖）且本地能找到 prettier
 * 可执行文件时才会运行，否则静默跳过——不替没有 prettier 约定的仓库改格式。
 *
 * 与 `subagent-checks.ts` 里的 `SAFE_PROGRAMS` 同一个判据：只信任项目自己的
 * 格式化工具，参数固定为 `--write <file>`，不认识任何调用方传入的额外参数。
 */
import { spawn } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'

/** 值得格式化的代码类扩展名；Markdown 不在内（会改写入者自己的文案与换行）。 */
const FORMAT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.css',
  '.scss',
  '.less',
  '.html',
  '.vue',
])

/** 生成目录与元数据目录不碰：那些文件不该由保存动作改写。 */
const SKIP_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'out',
  'build',
  '.pilot',
  'tmp',
  'release',
  'coverage',
  '.next',
])

const CONFIG_FILES = [
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.yml',
  '.prettierrc.yaml',
  '.prettierrc.toml',
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.mjs',
  'prettier.config.js',
  'prettier.config.cjs',
  'prettier.config.mjs',
  'prettier.config.ts',
]

/** prettier 可执行入口（v3 是 bin/prettier.cjs，v2 是 bin-prettier.js）。 */
const PRETTIER_BINS = ['node_modules/prettier/bin/prettier.cjs', 'node_modules/prettier/bin-prettier.js']

const FORMAT_TIMEOUT_MS = 10_000
const MAX_ASCEND = 8

export type FormatOutcome =
  | 'formatted'
  | 'not-configured'
  | 'no-prettier'
  | 'unsupported'
  | 'failed'
  | 'timeout'

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

interface ProjectInfo {
  configured: boolean
  /** 找到 prettier 可执行文件的目录（也是执行时的 cwd，让 prettier 读得到配置）。 */
  bin: string | null
  cwd: string | null
}

async function detectProject(startDir: string): Promise<ProjectInfo> {
  let configured = false
  let bin: string | null = null
  let cwd: string | null = null
  let dir = startDir
  for (let i = 0; i < MAX_ASCEND; i++) {
    if (!configured) {
      for (const name of CONFIG_FILES) {
        if (await exists(join(dir, name))) {
          configured = true
          break
        }
      }
    }
    if (!configured) {
      const pkgPath = join(dir, 'package.json')
      if (await exists(pkgPath)) {
        const parsed = await readFile(pkgPath, 'utf8')
          .then((raw) => JSON.parse(raw) as Record<string, unknown>)
          .catch(() => null)
        if (parsed) {
          const deps = {
            ...((parsed['dependencies'] as Record<string, unknown> | undefined) ?? {}),
            ...((parsed['devDependencies'] as Record<string, unknown> | undefined) ?? {}),
          }
          if ('prettier' in parsed || 'prettier' in deps) configured = true
        }
      }
    }
    if (!bin) {
      for (const rel of PRETTIER_BINS) {
        const candidate = join(dir, rel)
        if (await exists(candidate)) {
          bin = candidate
          cwd = dir
          break
        }
      }
    }
    if (configured && bin) break
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return { configured, bin, cwd }
}

function runPrettier(bin: string, cwd: string, target: string): Promise<FormatOutcome> {
  return new Promise((resolvePromise) => {
    let settled = false
    const finish = (outcome: FormatOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(outcome)
    }
    // 主进程里 process.execPath 是 Electron 本体：ELECTRON_RUN_AS_NODE 让它按 node
    // 运行 prettier 入口；单测里 execPath 就是 node，这个变量无副作用。
    const child = spawn(process.execPath, [bin, '--write', target], {
      cwd,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // 进程已经退出：忽略
      }
      finish('timeout')
    }, FORMAT_TIMEOUT_MS)
    child.on('error', () => finish('failed'))
    child.on('exit', (code) => finish(code === 0 ? 'formatted' : 'failed'))
  })
}

/**
 * 写文件或应用补丁之后调用：若项目声明了 prettier 就按项目规则格式化该文件。
 * 永不抛错——格式化是锦上添花，不能让它把一次成功写入变成工具失败。
 */
export async function formatAfterSave(root: string, path: string): Promise<FormatOutcome> {
  try {
    const target = isAbsolute(path) ? path : resolve(root, path)
    if (!FORMAT_EXTENSIONS.has(extname(target).toLowerCase())) return 'unsupported'
    const rel = isAbsolute(path) ? relative(root, target) : path
    if (rel.split(/[\\/]+/).some((segment) => SKIP_SEGMENTS.has(segment))) return 'unsupported'
    if (!(await exists(target))) return 'unsupported'
    const project = await detectProject(dirname(target))
    if (!project.bin) return project.configured ? 'no-prettier' : 'not-configured'
    if (!project.configured) return 'not-configured'
    return await runPrettier(project.bin, project.cwd ?? dirname(target), target)
  } catch {
    return 'failed'
  }
}

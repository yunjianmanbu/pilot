// 安装包里到底带不带源码，是打包配置层面的事实，只能靠产物证明。
// 这里真的跑 scripts/prepare-self-source.mjs 的两种模式，再读 build/self-source
// 的落盘内容：产品模式只剩一份 README，开发模式是一棵能 `pnpm build` 的源码树。
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const clientDir = fileURLToPath(new URL('../', import.meta.url))
const payload = join(clientDir, 'build', 'self-source')
const script = join(clientDir, 'scripts', 'prepare-self-source.mjs')

function prepare(...flags: string[]): void {
  execFileSync(process.execPath, [script, ...flags], { cwd: clientDir, stdio: 'pipe' })
}

describe('self-source payload', () => {
  it('ships no source at all for a product build', () => {
    prepare('--no-source')
    expect(readdirSync(payload)).toEqual(['README.md'])
    expect(existsSync(join(payload, 'src'))).toBe(false)
    expect(existsSync(join(payload, 'tests'))).toBe(false)
    const readme = readFileSync(join(payload, 'README.md'), 'utf8')
    expect(readme).toContain('不带 Pilot 源码')
    // 自升级仍要知道官方仓库地址，所以这份元数据两种模式都写。
    expect(existsSync(join(clientDir, 'build', 'self-source-git.json'))).toBe(true)
  }, 60_000)

  it('ships a buildable source tree for a development build', () => {
    prepare()
    expect(existsSync(join(payload, 'src', 'main', 'index.ts'))).toBe(true)
    expect(existsSync(join(payload, 'tests', 'self-source.test.ts'))).toBe(true)
    expect(existsSync(join(payload, 'build', 'icon.ico'))).toBe(true)
    const pkg = JSON.parse(readFileSync(join(payload, 'package.json'), 'utf8')) as { name: string }
    expect(pkg.name).toBe('pilot-agent')
    expect(readdirSync(payload)).not.toContain('node_modules')
    // 全量套件会并行起几百个 worker，复制 14 MB 源码树在挤压下会超过默认 15s。
  }, 120_000)

  it('rejects an unknown flag instead of guessing a mode', () => {
    expect(() => prepare('--no-src')).toThrow()
  })
})

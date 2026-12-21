import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formatAfterSave } from '../src/main/agent/format-after-save'

const created: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-format-'))
  created.push(dir)
  return dir
}

/** 假的 prettier 入口：把 `{a:1}` 改写成 `{ a: 1 }`，用来验证确实被调用且落盘。 */
async function fakePrettier(dir: string): Promise<void> {
  const bin = join(dir, 'node_modules', 'prettier', 'bin')
  await mkdir(bin, { recursive: true })
  await writeFile(
    join(bin, 'prettier.cjs'),
    [
      "const fs = require('node:fs')",
      "const target = process.argv[process.argv.length - 1]",
      "const before = fs.readFileSync(target, 'utf8')",
      "fs.writeFileSync(target, before.replace('{a:1}', '{ a: 1 }'))",
    ].join('\n'),
    'utf8',
  )
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('formatAfterSave', () => {
  it('项目没有 prettier 配置或依赖时跳过，文件原样保留', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'demo' }), 'utf8')
    const file = join(dir, 'a.ts')
    await writeFile(file, 'const x = {a:1}\n', 'utf8')
    expect(await formatAfterSave(dir, 'a.ts')).toBe('not-configured')
    expect(await readFile(file, 'utf8')).toBe('const x = {a:1}\n')
  })

  it('有配置且装了 prettier 时调用 --write 并改写文件', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, '.prettierrc'), '{}', 'utf8')
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'demo', devDependencies: { prettier: '^3.0.0' } }),
      'utf8',
    )
    await fakePrettier(dir)
    const file = join(dir, 'src', 'a.ts')
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(file, 'const x = {a:1}\n', 'utf8')
    expect(await formatAfterSave(dir, 'src/a.ts')).toBe('formatted')
    expect(await readFile(file, 'utf8')).toBe('const x = { a: 1 }\n')
  })

  it('Markdown 与生成目录不自动格式化', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, '.prettierrc'), '{}', 'utf8')
    await fakePrettier(dir)
    const md = join(dir, 'note.md')
    await writeFile(md, 'const x = {a:1}\n', 'utf8')
    expect(await formatAfterSave(dir, 'note.md')).toBe('unsupported')
    const dist = join(dir, 'dist')
    await mkdir(dist, { recursive: true })
    const built = join(dist, 'a.ts')
    await writeFile(built, 'const x = {a:1}\n', 'utf8')
    expect(await formatAfterSave(dir, 'dist/a.ts')).toBe('unsupported')
  })
})

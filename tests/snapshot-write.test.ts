import { mkdtemp, readFile, rm, stat, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeSnapshotFile } from '../src/main/snapshot-write'

/**
 * 回退要写回用户自己的文件，不能假定它们可写。
 *
 * 真实报告：回退到一个回退点时，`EPERM: operation not permitted, copyfile
 * ...风险监控接口V2.2.pdf`。那个 PDF 带 Windows 只读属性（实测 mode 100444），
 * 而 `copyFile` 覆盖只读目标在 Windows 上就是 EPERM，整次回退停在这一个文件上。
 *
 * 这里用真实文件系统（不 mock fs）钉住三件事：只读目标能被写回、写回后仍是
 * 只读、可写目标的属性不被顺手改掉。
 */

let dir = ''

async function file(name: string, content: string, readonly = false): Promise<string> {
  const path = join(dir, name)
  await writeFile(path, content)
  if (readonly) await chmod(path, 0o444)
  return path
}

function isReadOnly(mode: number): boolean {
  return (mode & 0o200) === 0
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pilot-snapshot-write-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('writeSnapshotFile', () => {
  it('覆盖带只读属性的文件（就是那个 EPERM 的场景）', async () => {
    const source = await file('blob', '快照内容')
    const target = await file('风险监控接口V2.2.pdf', '旧内容', true)
    expect(isReadOnly((await stat(target)).mode)).toBe(true)

    await writeSnapshotFile(source, target, '金租现有数据资料/风险监控接口V2.2.pdf')

    expect(await readFile(target, 'utf8')).toBe('快照内容')
  })

  it('写回后把只读属性还回去，不顺手改用户文件的权限', async () => {
    const source = await file('blob', '新内容')
    const target = await file('report.pdf', '旧内容', true)
    await writeSnapshotFile(source, target, 'report.pdf')
    expect(isReadOnly((await stat(target)).mode)).toBe(true)
  })

  it('可写目标照常覆盖，权限不变', async () => {
    const source = await file('blob', '新代码')
    const target = await file('index.ts', '旧代码')
    await writeSnapshotFile(source, target, 'index.ts')
    expect(await readFile(target, 'utf8')).toBe('新代码')
    expect(isReadOnly((await stat(target)).mode)).toBe(false)
  })

  it('目标文件不存在时直接新建，不需要先 chmod', async () => {
    const source = await file('blob', '文件内容')
    const target = join(dir, 'restored.pdf')
    await writeSnapshotFile(source, target, 'restored.pdf')
    expect(await readFile(target, 'utf8')).toBe('文件内容')
  })

  it('不是权限类错误时原样抛出，不吞掉真实问题', async () => {
    const target = await file('index.ts', '旧代码')
    await expect(writeSnapshotFile(join(dir, 'missing-blob'), target, 'index.ts')).rejects.toThrow(
      /ENOENT/,
    )
    expect(await readFile(target, 'utf8')).toBe('旧代码')
  })
})

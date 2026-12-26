// 旧版 Office（.doc/.xls/.ppt/.rtf/.odt…）内置解析器打不开：`read_file` 交给
// office-render 排版成 PDF 再提取。没有排版引擎时（测试环境、`pilot serve`）
// 不能只说「Binary files cannot be read as text」，要给出「存成哪种格式再读」。
import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// office-render 在模块顶层 import electron（office-kit 还会挂 app.once('before-quit')）；
// 这里只需要它走到「没有引擎」那条分支。
vi.mock('electron', () => ({
  app: {
    getPath: () => tmpdir(),
    getAppPath: () => process.cwd(),
    getVersion: () => '0.0.0',
    isPackaged: false,
    on: () => {},
    once: () => {},
    whenReady: async () => {},
  },
  ipcMain: { handle: () => {} },
  BrowserWindow: class {},
  shell: { openPath: async () => '' },
  dialog: {},
}))

import { readTextFile } from '../src/main/workspace'

const roots: string[] = []

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'pilot-legacy-'))
  roots.push(root)
  return root
}

// OLE2 复合文档的魔数：真正 `.doc` / `.xls` / `.ppt` 的头 8 个字节。
const OLE_HEADER = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])

describe('legacy office files through read_file', () => {
  it('names the legacy family and the format to convert to when no engine runs', async () => {
    const root = await makeRoot()
    await writeFile(join(root, '旧合同.doc'), OLE_HEADER)
    const error = await readTextFile(root, '旧合同.doc').then(
      () => null,
      (err: Error) => err,
    )
    expect(error).toBeInstanceOf(Error)
    expect(error?.message).toContain('legacy Word file')
    expect(error?.message).toContain('as .docx')
    expect(error?.message).not.toContain('Binary files cannot be read as text')
  })

  it('keeps the Excel and PowerPoint families apart', async () => {
    const root = await makeRoot()
    await writeFile(join(root, '旧表.xls'), OLE_HEADER)
    await writeFile(join(root, '旧片.ppt'), OLE_HEADER)
    const xls = await readTextFile(root, '旧表.xls').then(
      () => '',
      (err: Error) => err.message,
    )
    const ppt = await readTextFile(root, '旧片.ppt').then(
      () => '',
      (err: Error) => err.message,
    )
    expect(xls).toContain('legacy Excel file')
    expect(xls).toContain('as .xlsx')
    expect(ppt).toContain('legacy PowerPoint file')
    expect(ppt).toContain('as .pptx')
  })

  it('still rejects an unknown binary file as binary', async () => {
    const root = await makeRoot()
    await writeFile(join(root, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff]))
    const error = await readTextFile(root, 'blob.bin').then(
      () => null,
      (err: Error) => err,
    )
    expect(error?.message).toContain('Binary files cannot be read as text')
  })
})

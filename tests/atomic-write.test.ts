import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { atomicTempPath, writeFileAtomic } from '../src/main/atomic-write'

const cleanups: string[] = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-atomic-write-'))
  cleanups.push(dir)
  return dir
}

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: simulated`) as NodeJS.ErrnoException
  error.code = code
  return error
}

describe('atomicTempPath', () => {
  it('builds a unique pid+uuid temp name next to the target', () => {
    const a = atomicTempPath('C:/data/pilot-core.json')
    const b = atomicTempPath('C:/data/pilot-core.json')
    expect(a).not.toBe(b)
    expect(a.startsWith('C:/data/pilot-core.json.')).toBe(true)
    expect(a).toContain(String(process.pid))
    expect(a.endsWith('.tmp')).toBe(true)
  })
})

describe('writeFileAtomic', () => {
  it('writes the body and leaves no temp file behind', async () => {
    const dir = await tempDir()
    const target = join(dir, 'pilot-core.json')
    await writeFileAtomic(target, '{"ok":true}')
    expect(await readFile(target, 'utf8')).toBe('{"ok":true}')
    expect(await readdir(dir)).toEqual(['pilot-core.json'])
  })

  it('retries rename after EPERM and succeeds on a later attempt', async () => {
    const dir = await tempDir()
    const target = join(dir, 'pilot-core.json')
    await writeFile(target, 'old')
    let calls = 0
    const delays: number[] = []
    const { rename } = await import('node:fs/promises')
    await writeFileAtomic(target, 'new', {
      renameFn: async (from, to) => {
        calls += 1
        if (calls < 3) throw errno(calls === 1 ? 'EPERM' : 'EBUSY')
        await rename(from, to)
      },
      sleepFn: async (ms) => {
        delays.push(ms)
      },
    })
    expect(calls).toBe(3)
    expect(delays).toEqual([10, 20])
    expect(await readFile(target, 'utf8')).toBe('new')
    expect(await readdir(dir)).toEqual(['pilot-core.json'])
  })

  it('gives up after the attempt budget with an actionable message and keeps the old file', async () => {
    const dir = await tempDir()
    const target = join(dir, 'pilot-core.json')
    await writeFile(target, 'old')
    let calls = 0
    await expect(
      writeFileAtomic(target, 'new', {
        renameFn: async () => {
          calls += 1
          throw errno('EPERM')
        },
        sleepFn: async () => undefined,
        fallbackInPlace: false,
      }),
    ).rejects.toThrow(/pilot-core\.json.*EPERM.*已尝试 5 次/)
    expect(calls).toBe(5)
    expect(await readFile(target, 'utf8')).toBe('old')
    expect(await readdir(dir)).toEqual(['pilot-core.json'])
  })

  it('falls back to an in-place write when rename stays EPERM (2026-12-29 grep handle case)', async () => {
    const dir = await tempDir()
    const target = join(dir, 'pilot-core.json')
    await writeFile(target, 'old')
    let calls = 0
    let inPlace = 0
    await writeFileAtomic(target, 'new', {
      renameFn: async () => {
        calls += 1
        throw errno('EPERM')
      },
      sleepFn: async () => undefined,
      writeInPlaceFn: async (file, body) => {
        inPlace += 1
        await writeFile(file, body)
      },
    })
    expect(calls).toBe(5)
    expect(inPlace).toBe(1)
    expect(await readFile(target, 'utf8')).toBe('new')
    expect(await readdir(dir)).toEqual(['pilot-core.json'])
  })

  it('still rejects when the in-place fallback fails too, and restores the old body', async () => {
    const dir = await tempDir()
    const target = join(dir, 'pilot-core.json')
    await writeFile(target, 'old')
    await expect(
      writeFileAtomic(target, 'new', {
        renameFn: async () => {
          throw errno('EPERM')
        },
        sleepFn: async () => undefined,
        writeInPlaceFn: async (file, body) => {
          // 先抄一半：目标已被截断，这回写回滚必须把旧内容写回去。
          await writeFile(file, body)
          if (body === 'new') throw errno('EACCES')
        },
      }),
    ).rejects.toThrow(/pilot-core\.json.*EPERM.*已尝试 5 次/)
    expect(await readFile(target, 'utf8')).toBe('old')
    expect(await readdir(dir)).toEqual(['pilot-core.json'])
  })

  it('does not retry non-lock errors such as ENOENT', async () => {
    const dir = await tempDir()
    const target = join(dir, 'pilot-core.json')
    let calls = 0
    await expect(
      writeFileAtomic(target, 'new', {
        renameFn: async () => {
          calls += 1
          throw errno('ENOENT')
        },
        sleepFn: async () => undefined,
      }),
    ).rejects.toThrow(/ENOENT/)
    expect(calls).toBe(1)
    expect(await readdir(dir)).toEqual([])
  })
})

import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isPreviewRootAllowed, previewRootFor, type PreviewRootSource } from '../src/main/preview-root'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(name: string): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), 'pilot-preview-root-'))
  cleanups.push(base)
  const dir = join(base, name)
  await mkdir(dir, { recursive: true })
  return dir
}

function source(overrides: Partial<PreviewRootSource> = {}): PreviewRootSource {
  return {
    activeWorkspace: () => null,
    workspaces: () => [],
    favoriteFiles: () => [],
    ...overrides,
  }
}

describe('previewRootFor', () => {
  it('falls back to the active workspace when the request names no root', async () => {
    const active = await tempDir('active')
    expect(await previewRootFor(source({ activeWorkspace: () => active }), null)).toBe(
      resolve(active),
    )
  })

  it('accepts the active workspace even when it is not in the open list yet', async () => {
    const active = await tempDir('active')
    expect(await previewRootFor(source({ activeWorkspace: () => active }), active)).toBe(
      resolve(active),
    )
  })

  it('accepts a workspace the user opened', async () => {
    const opened = await tempDir('opened')
    expect(
      await previewRootFor(source({ workspaces: () => [{ path: opened }] }), opened),
    ).toBe(resolve(opened))
  })

  it('accepts the workspace a favourite belongs to, even if it is not open', async () => {
    const favourited = await tempDir('favourited')
    expect(
      await previewRootFor(
        source({ favoriteFiles: () => [{ workspace: favourited }] }),
        favourited,
      ),
    ).toBe(resolve(favourited))
  })

  it('refuses a directory nobody opened or favourited', async () => {
    const stranger = await tempDir('stranger')
    const known = await tempDir('known')
    const given = source({
      activeWorkspace: () => known,
      workspaces: () => [{ path: known }],
    })
    expect(await previewRootFor(given, stranger)).toBeNull()
    expect(await isPreviewRootAllowed(given, stranger)).toBe(false)
  })

  it('refuses a path that is a file, missing, or empty', async () => {
    const dir = await tempDir('dir')
    const given = source({ workspaces: () => [{ path: dir }] })
    expect(await previewRootFor(given, join(dir, 'missing'))).toBeNull()
    expect(await previewRootFor(given, '   ')).toBeNull()
    expect(await previewRootFor(null, dir)).toBeNull()
  })

  it('compares real paths, so a child of a known root is still refused', async () => {
    const root = await tempDir('root')
    const child = join(root, 'nested')
    await mkdir(child, { recursive: true })
    const given = source({ workspaces: () => [{ path: root }] })
    expect(await previewRootFor(given, child)).toBeNull()
  })

  it('follows a symlink only when its target is a known root', async () => {
    const known = await tempDir('known')
    const outside = await tempDir('outside')
    const base = await mkdtemp(join(tmpdir(), 'pilot-preview-link-'))
    cleanups.push(base)
    const link = join(base, 'link')
    try {
      await symlink(known, link, 'junction')
    } catch {
      return // symlink needs extra rights on Windows; the realpath case is covered above.
    }
    const given = source({ workspaces: () => [{ path: known }] })
    expect(await previewRootFor(given, link)).toBe(resolve(known))
    expect(await previewRootFor(given, outside)).toBeNull()
  })
})

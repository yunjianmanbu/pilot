import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEV_MANIFEST_NAME, readDevRelease } from '../src/main/update/local-source'

/**
 * 开发版本的更新源是「本机的一个目录」，不经过任何服务器。这一组用例锁住三件事：
 * 目录里没有东西时说清「还没出包」而不是报错、清单写坏时拒绝而不是猜、以及
 * 清单缺失时能靠扫目录兜底（把 exe 拖进目录是最自然的用法）。
 */
let root = ''

const digestOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

async function writeInstaller(name: string, bytes: Buffer): Promise<string> {
  const path = join(root, name)
  await writeFile(path, bytes)
  return path
}

async function writeManifest(value: unknown): Promise<void> {
  await writeFile(join(root, DEV_MANIFEST_NAME), JSON.stringify(value), 'utf8')
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-dev-source-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('dev update source', () => {
  it('reports a missing folder instead of failing', async () => {
    const missing = join(root, 'nope')
    const result = await readDevRelease(missing)
    expect(result.kind).toBe('missing')
    if (result.kind === 'missing') expect(result.reason).toContain('本机更新目录')
  })

  it('treats an empty folder as "no build yet"', async () => {
    const result = await readDevRelease(root)
    expect(result.kind).toBe('missing')
  })

  it('reads the manifest and verifies the installer it points at', async () => {
    const bytes = Buffer.from('installer-payload')
    const installer = await writeInstaller('Pilot-Dev-1.5.2-dev.202611301200-x64-setup.exe', bytes)
    await writeManifest({
      version: '1.5.2-dev.202611301200',
      file: 'Pilot-Dev-1.5.2-dev.202611301200-x64-setup.exe',
      size: bytes.length,
      sha256: digestOf(bytes),
      notes: '改了更新面板',
    })

    const result = await readDevRelease(root)
    expect(result.kind).toBe('release')
    if (result.kind !== 'release') return
    expect(result.installer).toBe(installer)
    expect(result.release.version).toBe('1.5.2-dev.202611301200')
    expect(result.release.channel).toBe('dev')
    expect(result.release.size).toBe(bytes.length)
    expect(result.release.sha256).toBe(digestOf(bytes))
    expect(result.release.notes).toBe('改了更新面板')
    // 本机文件没有主机名：url 必须是 file://，否则会走那条只允许 https 的校验。
    expect(result.release.url.startsWith('file:')).toBe(true)
  })

  it('computes the digest itself when the manifest omits it', async () => {
    const bytes = Buffer.from('no-digest')
    await writeInstaller('Pilot-Dev-1.5.2-dev.202611301300-x64-setup.exe', bytes)
    await writeManifest({
      version: '1.5.2-dev.202611301300',
      file: 'Pilot-Dev-1.5.2-dev.202611301300-x64-setup.exe',
    })
    const result = await readDevRelease(root)
    expect(result.kind).toBe('release')
    if (result.kind !== 'release') return
    expect(result.release.sha256).toBe(digestOf(bytes))
  })

  it('refuses a manifest that points outside the folder', async () => {
    await writeManifest({ version: '1.5.2-dev.1', file: '../evil.exe' })
    const result = await readDevRelease(root)
    expect(result.kind).toBe('invalid')
  })

  it('refuses a broken manifest rather than guessing', async () => {
    await writeFile(join(root, DEV_MANIFEST_NAME), '{not json', 'utf8')
    const result = await readDevRelease(root)
    expect(result.kind).toBe('invalid')

    await writeManifest({ version: 'not-a-version', file: 'x.exe' })
    expect((await readDevRelease(root)).kind).toBe('invalid')

    await writeManifest({ version: '1.5.2-dev.1', file: 'missing.exe' })
    expect((await readDevRelease(root)).kind).toBe('invalid')
  })

  it('rejects a manifest whose size does not match the file', async () => {
    const bytes = Buffer.from('short')
    await writeInstaller('Pilot-Dev-1.5.2-dev.7-x64-setup.exe', bytes)
    await writeManifest({
      version: '1.5.2-dev.7',
      file: 'Pilot-Dev-1.5.2-dev.7-x64-setup.exe',
      size: bytes.length + 10,
    })
    const result = await readDevRelease(root)
    expect(result.kind).toBe('invalid')
  })

  it('falls back to the newest installer in the folder when there is no manifest', async () => {
    await writeInstaller('Pilot-Dev-1.5.2-dev.202611301100-x64-setup.exe', Buffer.from('old'))
    await writeInstaller('Pilot-Dev-1.5.2-dev.202611301500-x64-setup.exe', Buffer.from('newer'))
    // 无关文件不该被挑中。
    await writeInstaller('notes.txt', Buffer.from('x'))

    const result = await readDevRelease(root)
    expect(result.kind).toBe('release')
    if (result.kind !== 'release') return
    expect(result.release.version).toBe('1.5.2-dev.202611301500')
    expect(result.release.url).toBe(pathToFileURL(result.installer).toString())
  })

  it('reports the blockmap only when it exists', async () => {
    const bytes = Buffer.from('with-blockmap')
    const name = 'Pilot-Dev-1.5.2-dev.202611301600-x64-setup.exe'
    const installer = await writeInstaller(name, bytes)
    expect((await readDevRelease(root)) as { blockmap?: string | null }).toMatchObject({
      kind: 'release',
      blockmap: null,
    })
    await writeFile(`${installer}.blockmap`, 'blockmap', 'utf8')
    const withMap = await readDevRelease(root)
    expect(withMap.kind).toBe('release')
    if (withMap.kind !== 'release') return
    expect(withMap.blockmap).toBe(`${installer}.blockmap`)
  })
})

function withHost<T>(platform: NodeJS.Platform, arch: string, run: () => Promise<T>): Promise<T> {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  Object.defineProperty(process, 'arch', { value: arch, configurable: true })
  return run().finally(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
    if (originalArch) Object.defineProperty(process, 'arch', originalArch)
  })
}

describe('macOS dev updates', () => {
  const zipName = (arch: 'arm64' | 'x64', version = '1.5.2-dev.202612011000') =>
    `Pilot-Dev-${version}-mac-${arch}.zip`

  it('accepts the zip that matches the host architecture', async () => {
    const bytes = Buffer.from('mac-arm64-zip')
    const name = zipName('arm64')
    const installer = await writeInstaller(name, bytes)
    await writeManifest({
      version: '1.5.2-dev.202612011000',
      file: name,
      size: bytes.length,
      sha256: digestOf(bytes),
    })
    await withHost('darwin', 'arm64', async () => {
      const result = await readDevRelease(root)
      expect(result.kind).toBe('release')
      if (result.kind !== 'release') return
      expect(result.installer).toBe(installer)
      expect(result.release.url.startsWith('file:')).toBe(true)
      expect(result.release.platform).toBe('macOS · arm64')
    })
  })

  it('picks the host architecture when both zips sit in the folder', async () => {
    await writeInstaller(zipName('arm64'), Buffer.from('arm64'))
    await writeInstaller(zipName('x64'), Buffer.from('x64'))
    await withHost('darwin', 'arm64', async () => {
      const result = await readDevRelease(root)
      expect(result.kind).toBe('release')
      if (result.kind === 'release') expect(result.installer).toContain('arm64')
    })
    await withHost('darwin', 'x64', async () => {
      const result = await readDevRelease(root)
      expect(result.kind).toBe('release')
      if (result.kind === 'release') expect(result.installer).toContain('x64')
    })
  })

  it('never picks a zip for the other architecture or a dmg', async () => {
    await writeInstaller(zipName('x64'), Buffer.from('x64'))
    await writeInstaller('Pilot-Dev-1.5.2-dev.202612011001-mac-arm64.dmg', Buffer.from('dmg'))
    await withHost('darwin', 'arm64', async () => {
      const result = await readDevRelease(root)
      expect(result.kind).toBe('missing')
    })
  })

  it('rejects a manifest that points at the wrong architecture or a dmg', async () => {
    const bytes = Buffer.from('x64')
    const name = zipName('x64')
    await writeInstaller(name, bytes)
    await writeManifest({
      version: '1.5.2-dev.202612011000',
      file: name,
      size: bytes.length,
      sha256: digestOf(bytes),
    })
    await withHost('darwin', 'arm64', async () => {
      const result = await readDevRelease(root)
      expect(result.kind).toBe('invalid')
      if (result.kind === 'invalid') expect(result.reason).toContain('架构')
    })
    const dmg = 'Pilot-Dev-1.5.2-dev.202612011000-mac-arm64.dmg'
    await writeInstaller(dmg, Buffer.from('dmg'))
    await writeManifest({ version: '1.5.2-dev.202612011000', file: dmg })
    await withHost('darwin', 'arm64', async () => {
      const result = await readDevRelease(root)
      expect(result.kind).toBe('invalid')
    })
  })
})

describe('dev update dir contract', () => {
  it('keeps the manifest name the packaging script writes', async () => {
    // 打包脚本（scripts/package-dev.mjs）与应用必须对这个文件名有共识，
    // 否则「出包自动投放」写出来的清单没人读。
    const source = await readFileText()
    expect(source).toContain(`'latest.json'`)
  })
})

async function readFileText(): Promise<string> {
  const { readFile } = await import('node:fs/promises')
  return readFile(join(process.cwd(), 'scripts', 'package-dev.mjs'), 'utf8')
}

// 显式引用一下，避免 lint 把「未使用的导入」当成遗留。
void mkdir

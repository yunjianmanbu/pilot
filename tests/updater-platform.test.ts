import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { UpdateState } from '../src/shared/types'

vi.mock('node:child_process', () => ({
  spawn: () => {
    throw new Error('these tests never spawn a process')
  },
}))

vi.mock('electron', () => ({
  app: { getVersion: () => '0.1.88', isPackaged: true, quit: () => undefined },
  net: {
    fetch: async () => {
      throw new Error('these tests never reach the network')
    },
  },
}))

const { UpdaterService, sameInstallerKind } = await import('../src/main/updater')

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return run()
  } finally {
    if (original) Object.defineProperty(process, 'platform', original)
  }
}

async function withPlatformAsync<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return await run()
  } finally {
    if (original) Object.defineProperty(process, 'platform', original)
  }
}

describe('installer kind matching for delta bases', () => {
  it('keeps deltas inside one artifact format', () => {
    expect(sameInstallerKind('Pilot-0.1.88-x64-setup.exe', 'Pilot-0.1.89-x64-setup.exe')).toBe(true)
    expect(sameInstallerKind('Pilot-0.1.88-mac-arm64.zip', 'Pilot-0.1.89-mac-arm64.zip')).toBe(true)
    // A dmg is a compressed disk image: its blocks never line up with the zip
    // the updater downloads, so it must not be offered as a base.
    expect(sameInstallerKind('Pilot-0.1.88-mac-arm64.dmg', 'Pilot-0.1.89-mac-arm64.zip')).toBe(false)
    expect(sameInstallerKind('Pilot-0.1.88-x64-setup.exe', 'Pilot-0.1.89-mac-arm64.zip')).toBe(false)
  })

  it('separates the two mac architectures', () => {
    expect(sameInstallerKind('Pilot-0.1.88-mac-arm64.zip', 'Pilot-0.1.89-mac-x64.zip')).toBe(false)
    expect(sameInstallerKind('Pilot-0.1.88-mac-x64.zip', 'Pilot-0.1.89-mac-x64.zip')).toBe(true)
  })
})

describe('platform gate', () => {
  function statusFor(platform: NodeJS.Platform): UpdateState['status'] {
    return withPlatform(platform, () => {
      const service = new UpdaterService({
        currentVersion: '0.1.88',
        userDataDir: 'C:\\tmp\\pilot-update-test',
        isPackaged: true,
        onState: () => undefined,
      })
      return service.stateSnapshot().status
    })
  }

  it('enables the updater where it can apply an update', () => {
    // Windows drives the NSIS installer, macOS stages the zip and swaps the
    // bundle; Linux has no path yet and stays disabled.
    expect(statusFor('win32')).toBe('idle')
    expect(statusFor('darwin')).toBe('idle')
    expect(statusFor('linux')).toBe('disabled')
  })
})

describe('dev channel', () => {
  function devState(platform: NodeJS.Platform = 'win32'): UpdateState {
    return withPlatform(platform, () => {
      const service = new UpdaterService({
        currentVersion: '1.5.2-dev',
        userDataDir: 'C:\\tmp\\pilot-update-test',
        isPackaged: true,
        channel: 'dev',
        onState: () => undefined,
      })
      return service.stateSnapshot()
    })
  }

  it('never offers an online update, even where the product build would', () => {
    // 本机装的 dev 版被一份 stable 包顶掉，等于把正在改的代码连同自升级基线一起换掉。
    // 但「不联网」不等于「不能更新」：更新只能来自本机更新目录。
    const state = devState('win32')
    expect(state.status).not.toBe('disabled')
    expect(state.channel).toBe('dev')
    expect(state.message).toContain('本机更新目录')
    expect(state.message).toContain('不联网')
  })

  it('stays on the local path on macOS too, where the product build updates', () => {
    const state = devState('darwin')
    expect(state.status).not.toBe('disabled')
    expect(state.message).toContain('本机更新目录')
  })

  it('keeps the product build on the normal path', () => {
    const state = withPlatform('win32', () =>
      new UpdaterService({
        currentVersion: '1.5.2',
        userDataDir: 'C:\\tmp\\pilot-update-test',
        isPackaged: true,
        channel: 'production',
        onState: () => undefined,
      }).stateSnapshot(),
    )
    expect(state.status).toBe('idle')
    expect(state.channel).toBe('production')
    expect(state.message).not.toContain('开发版')
  })

  // 下面几条测的是「dev 通道从本机目录取包」这条路径，与平台无关；平台门控由
  // 上面的 platform gate 用例覆盖。显式传 supported 才能让它们在 Linux CI 上也
  // 跑到被测分支，而不是在构造时就被平台门控判成 disabled。
  it('reads the local update dir instead of the network as a dev build', async () => {
    const service = new UpdaterService({
      currentVersion: '1.5.2-dev.202611301200',
      userDataDir: 'C:\\tmp\\pilot-update-test',
      isPackaged: true,
      channel: 'dev',
      supported: true,
      onState: () => undefined,
    })
    // 网络在模块级就被 mock 成抛错：开发版一旦真的去查，这里会红。
    const state = await service.check()
    // 本机目录不存在：不是“不可用”，而是“还没出包”，而且不能因此变成 error。
    expect(state.status).toBe('idle')
    expect(state.message).toContain('本机更新目录')
  })

  it('stays disabled for an unpackaged dev instance', async () => {
    const service = new UpdaterService({
      currentVersion: '1.5.2-dev.202611301200',
      userDataDir: 'C:\\tmp\\pilot-update-test',
      isPackaged: false,
      channel: 'dev',
      supported: true,
      onState: () => undefined,
    })
    const state = await service.check()
    // 没打包就没有安装器可应用：即使平台支持应用内更新，也还是 disabled。
    expect(state.status).toBe('disabled')
  })

  it('checks, copies and verifies a build from the local folder without the network', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-dev-update-'))
    const localDir = join(root, 'dev-updates')
    const userDataDir = join(root, 'userdata')
    await mkdir(localDir, { recursive: true })
    const bytes = Buffer.from('installer-bytes-for-local-update')
    const name = 'Pilot-Dev-1.5.2-dev.202611301900-x64-setup.exe'
    await writeFile(join(localDir, name), bytes)
    await writeFile(
      join(localDir, 'latest.json'),
      JSON.stringify({
        version: '1.5.2-dev.202611301900',
        file: name,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        notes: '本地增量更新',
      }),
      'utf8',
    )

    try {
      const service = new UpdaterService({
        currentVersion: '1.5.2-dev.202611301200',
        userDataDir,
        isPackaged: true,
        channel: 'dev',
        devUpdateDir: localDir,
        supported: true,
        onState: () => undefined,
      })
      // 模块级 net.fetch 抛错：这条路一旦碰到网络就红。
      const checked = await service.check()
      expect(checked.status).toBe('available')
      expect(checked.release?.version).toBe('1.5.2-dev.202611301900')
      expect(checked.release?.url.startsWith('file:')).toBe(true)
      expect(checked.release?.notes).toBe('本地增量更新')

      const downloaded = await service.download()
      expect(downloaded.status).toBe('ready')
      expect(downloaded.message).toContain('SHA-256')

      // 复制到 updates/ 的副本必须与源字节一致，安装器指向的是这个副本。
      const copy = join(userDataDir, 'updates', name)
      expect((await stat(copy)).size).toBe(bytes.length)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('checks and copies a mac zip from the local folder on macOS', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-dev-update-mac-'))
    const localDir = join(root, 'dev-updates')
    const userDataDir = join(root, 'userdata')
    await mkdir(localDir, { recursive: true })
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
    const bytes = Buffer.from('mac-zip-bytes-for-local-update')
    const name = `Pilot-Dev-1.5.2-dev.202612011900-mac-${arch}.zip`
    await writeFile(join(localDir, name), bytes)
    await writeFile(
      join(localDir, 'latest.json'),
      JSON.stringify({
        version: '1.5.2-dev.202612011900',
        file: name,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      }),
      'utf8',
    )
    try {
      const checked = await withPlatformAsync('darwin', async () => {
        const service = new UpdaterService({
          currentVersion: '1.5.2-dev.202612011200',
          userDataDir,
          isPackaged: true,
          channel: 'dev',
          devUpdateDir: localDir,
          supported: true,
          onState: () => undefined,
        })
        const result = await service.check()
        expect(result.status).toBe('available')
        expect(result.release?.version).toBe('1.5.2-dev.202612011900')
        const downloaded = await service.download()
        expect(downloaded.status).toBe('ready')
        return downloaded
      })
      expect(checked.message).toContain('SHA-256')
      expect((await stat(join(userDataDir, 'updates', name))).size).toBe(bytes.length)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reports a ready-to-install build as unchanged when nothing newer exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-dev-update-'))
    const localDir = join(root, 'dev-updates')
    await mkdir(localDir, { recursive: true })
    const bytes = Buffer.from('only-one-build')
    const name = 'Pilot-Dev-1.5.2-dev.202611302000-x64-setup.exe'
    await writeFile(join(localDir, name), bytes)
    try {
      const service = new UpdaterService({
        currentVersion: '1.5.2-dev.202611301200',
        userDataDir: join(root, 'userdata'),
        isPackaged: true,
        channel: 'dev',
        devUpdateDir: localDir,
        supported: true,
        onState: () => undefined,
      })
      // 没有 latest.json 时靠扫目录兜底：把 exe 拖进目录就能更新。
      const checked = await service.check()
      expect(checked.status).toBe('available')
      expect(checked.release?.version).toBe('1.5.2-dev.202611302000')
      const ready = await service.download()
      expect(ready.status).toBe('ready')

      const again = await service.check()
      expect(again.status).toBe('ready')
      expect(again.release?.version).toBe('1.5.2-dev.202611302000')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

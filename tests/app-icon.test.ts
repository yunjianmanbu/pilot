import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false, getVersion: () => '1.5.2' },
}))

import { appIconPath, iconFileNames } from '../src/main/app-icon'

const root = join('C:', 'app', 'resources', 'build')

describe('iconFileNames', () => {
  it('prefers the .ico on Windows and the .png elsewhere', () => {
    expect(iconFileNames('win32', false)).toEqual(['icon.ico', 'icon.png'])
    expect(iconFileNames('darwin', false)).toEqual(['icon.png', 'icon.ico'])
  })

  it('puts the white-dot dev icon ahead of the product one, keeping a fallback', () => {
    // dev 版缺图标时回退到产品图标，不能让任务栏出现空白方块。
    expect(iconFileNames('win32', true)).toEqual([
      'icon-dev.ico',
      'icon-dev.png',
      'icon.ico',
      'icon.png',
    ])
  })
})

describe('appIconPath', () => {
  const onlyDev = (file: string) => file.includes('icon-dev.')
  const onlyProduct = (file: string) => file.includes('icon.') && !file.includes('-dev.')

  it('picks the white-dot icon for the dev channel', () => {
    expect(appIconPath({ channel: 'dev', platform: 'win32', roots: [root], exists: onlyDev })).toBe(
      join(root, 'icon-dev.ico'),
    )
  })

  it('never returns a dev icon for the product channel', () => {
    expect(
      appIconPath({ channel: 'production', platform: 'win32', roots: [root], exists: onlyProduct }),
    ).toBe(join(root, 'icon.ico'))
    // 产品版即使磁盘上只剩 dev 图标也不该拿它顶上。
    expect(appIconPath({ channel: 'production', platform: 'win32', roots: [root], exists: onlyDev })).toBe('')
  })

  it('falls back to the product icon when the dev build has none', () => {
    expect(appIconPath({ channel: 'dev', platform: 'darwin', roots: [root], exists: () => true })).toBe(
      join(root, 'icon-dev.png'),
    )
    expect(
      appIconPath({ channel: 'dev', platform: 'darwin', roots: [root], exists: onlyProduct }),
    ).toBe(join(root, 'icon.png'))
  })
})

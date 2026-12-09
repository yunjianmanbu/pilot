import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  DEV_CHANNEL,
  PRODUCT_CHANNEL,
  channelSeparationProblems,
  staleInstallDirs,
} from '../scripts/lib/build-channels.mjs'

const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')

describe('installer configuration', () => {
  it('installs per user and never requests elevation', () => {
    const yml = read('electron-builder.yml')
    expect(yml).toMatch(/perMachine:\s*false/)
    expect(yml).toMatch(/allowElevation:\s*false/)
  })

  it('forces per-user mode even when a machine-wide copy exists', () => {
    const nsh = read('build/installer.nsh')
    expect(nsh).toContain('!macro customInit')
    expect(nsh).toContain('StrCpy $hasPerMachineInstallation "0"')
    expect(nsh).toContain('StrCpy $hasPerUserInstallation "1"')
    expect(nsh).toContain('!insertmacro setInstallModePerUser')
    expect(nsh).toContain('!macro customInstallMode')
    expect(nsh).toContain('StrCpy $isForceCurrentInstall "1"')
  })

  /**
   * 内置源码只属于开发版。yml 必须只引用 build/self-source 这一个由
   * prepare-self-source.mjs 按模式填充的目录——否则产品包会把 src/ 与
   * tests/ 直接搬进 resources/source。
   */
  it('takes the source payload from one switchable directory, never from the repo root', () => {
    const yml = read('electron-builder.yml')
    expect(yml).toMatch(/^\s+- from: build\/self-source\s*$/m)
    // 顶层 `builtin-tools → builtin-tools` 是另一回事（工具注册表自己用），
    // 这里只管“被搬进 source/ 的东西不允许直接来自仓库根”。
    for (const entry of ['src', 'tests', 'scripts', 'companion']) {
      expect(yml).not.toMatch(new RegExp(`^\\s+- from: ${entry}\\s*$`, 'm'))
      expect(yml).not.toMatch(new RegExp(`to: source/${entry}\\s*$`, 'm'))
    }
    // builtin-tools 仍有顶层条目（工具注册表自己用），但不能直接从仓库根进 source/。
    expect(yml).not.toMatch(/to: source\/builtin-tools\s*$/m)
  })

  it('lets only development packaging ship source', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
    for (const name of ['package:win', 'package:mac', 'package:linux', 'package:dir']) {
      expect(pkg.scripts[name]).toContain('prepare:self-source:product')
    }
    expect(pkg.scripts['prepare:self-source']).toBe('node scripts/prepare-self-source.mjs')
    expect(pkg.scripts['prepare:self-source:product']).toBe(
      'node scripts/prepare-self-source.mjs --no-source',
    )
  })
})

/**
 * 产品版增量更新会静默跑 NSIS 安装器，它把「路径以 $INSTDIR 开头」的进程全部
 * Stop-Process（`allowOnlyOneInstallerInstance.nsh`），而 $INSTDIR 是
 * `…\Programs\Pilot` 且没有尾部分隔符。开发版叫 `PilotDev` 时就被这么杀过，
 * 连正在跑的那一轮一起消失。这组用例把「两个通道必须互不为路径前缀」锁住。
 */
describe('desktop channel separation', () => {
  it('keeps the shipped product executable name in sync with the channel constants', () => {
    const yml = read('electron-builder.yml')
    expect(yml).toMatch(
      new RegExp(`^\\s+executableName:\\s*${PRODUCT_CHANNEL.executableName}\\s*$`, 'm'),
    )
  })

  it('never lets the dev install directory sit inside a path the product installer kills', () => {
    expect(channelSeparationProblems()).toEqual([])
  })

  it('rejects the PilotDev layout killed by a product update', () => {
    const problems = channelSeparationProblems({
      dev: { ...DEV_CHANNEL, executableName: 'PilotDev' },
    })
    expect(problems).toHaveLength(1)
    expect(problems.join(' ')).toContain('Programs\\PilotDev')
  })

  it('rejects the spaced Pilot Dev layout too', () => {
    expect(
      channelSeparationProblems({ dev: { ...DEV_CHANNEL, executableName: 'Pilot Dev' } }),
    ).toHaveLength(1)
  })

  it('rejects two channels sharing one appId', () => {
    const problems = channelSeparationProblems({
      dev: { ...DEV_CHANNEL, appId: PRODUCT_CHANNEL.appId },
    })
    expect(problems.join(' ')).toContain('appId')
  })

  it('lists leftover dev directories the product installer would still stop', () => {
    expect(staleInstallDirs(['Pilot', 'PilotDev', 'Pilot Dev', 'DevPilot', 'utools'])).toEqual([
      'PilotDev',
      'Pilot Dev',
    ])
  })
})

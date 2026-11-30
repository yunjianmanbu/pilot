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

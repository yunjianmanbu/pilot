import { describe, expect, it } from 'vitest'
import {
  assertReleaseArtifact,
  assertReleaseVersion,
  isDevArtifactName,
  isDevReleaseVersion,
} from '../scripts/lib/release-channel.mjs'

/**
 * 发布链路的闸门是「只要失效一次，所有用户就收到一份自测包」的那种代码，所以
 * 两个方向都要钉住：开发版必须被挡，产品化版必须一路放行（误挡会让发版卡死）。
 */
describe('isDevReleaseVersion', () => {
  it('catches the suffix package-dev.mjs writes', () => {
    expect(isDevReleaseVersion('1.5.2-dev')).toBe(true)
    expect(isDevReleaseVersion('1.5.2-dev.3')).toBe(true)
    expect(isDevReleaseVersion(' 1.5.2-DEV ')).toBe(true)
  })

  it('lets every product version through', () => {
    expect(isDevReleaseVersion('1.5.2')).toBe(false)
    expect(isDevReleaseVersion('1.1.35')).toBe(false)
    // `develop` 不是开发版后缀：误判会让一版正式包发不出去。
    expect(isDevReleaseVersion('1.5.2-develop')).toBe(false)
    expect(isDevReleaseVersion('')).toBe(false)
  })
})

describe('isDevArtifactName', () => {
  it('catches the artifact names of the dev builder', () => {
    expect(isDevArtifactName('Pilot-Dev-1.5.2-dev-x64-setup.exe')).toBe(true)
    expect(isDevArtifactName('Pilot-Dev-1.5.2-dev-mac-arm64.dmg')).toBe(true)
    expect(isDevArtifactName('pilot-dev-1.5.2-dev-linux-x86_64.AppImage')).toBe(true)
  })

  it('lets product artifacts through', () => {
    expect(isDevArtifactName('Pilot-1.5.2-x64-setup.exe')).toBe(false)
    expect(isDevArtifactName('Pilot-1.5.2-mac-arm64.zip')).toBe(false)
    expect(isDevArtifactName('Pilot-1.1.35.wgt')).toBe(false)
  })
})

describe('assert helpers', () => {
  it('throws with the way out in the message', () => {
    expect(() => assertReleaseVersion('1.5.2-dev', 'upload-release-assets')).toThrow(/开发版/)
    expect(() => assertReleaseVersion('1.5.2-dev', 'upload-release-assets')).toThrow(/1\.5\.2/)
    expect(() => assertReleaseArtifact('Pilot-Dev-1.5.2-dev-x64-setup.exe', 'x')).toThrow(
      /release-dev/,
    )
  })

  it('stays silent for the product build', () => {
    expect(() => assertReleaseVersion('1.5.2', 'x')).not.toThrow()
    expect(() => assertReleaseArtifact('Pilot-1.5.2-x64-setup.exe', 'x')).not.toThrow()
  })
})

import { describe, expect, it } from 'vitest'
import {
  buildCommands,
  formatCommand,
  parseArgs,
  RELEASE_STEPS,
  selectSteps,
  validateProductVersion,
} from '../scripts/lib/release-plan.mjs'

/**
 * 编排层是「顺序错一次就发出一份坏清单」的代码，所以钉两件事：
 * 步骤之间的依赖顺序，以及每一步在 DRY / APPLY 下拼出来的命令。
 * 命令拼错的症状很晚才暴露（清单写了但文件没传），只能靠这里先拦住。
 */
const ids = RELEASE_STEPS.map((s) => s.id)
const indexOf = (id: string) => ids.indexOf(id)

describe('步骤顺序', () => {
  it('keeps manifest before download', () => {
    // deploy-desktop-release.ps1 的第一段就要求清单与安装包一致
    expect(indexOf('manifest')).toBeLessThan(indexOf('download'))
  })

  it('keeps split before every push and release', () => {
    expect(indexOf('split')).toBeLessThan(indexOf('push-github'))
    expect(indexOf('split')).toBeLessThan(indexOf('push-gitee'))
    expect(indexOf('split')).toBeLessThan(indexOf('github-release'))
  })

  it('keeps github-release before its assets', () => {
    // 资产挂在 Release 上，Release 不存在时上传必然 404
    expect(indexOf('github-release')).toBeLessThan(indexOf('assets'))
  })

  it('keeps the remote version check last among read steps', () => {
    expect(indexOf('verify-remote')).toBeGreaterThan(indexOf('push-gitee'))
  })

  it('marks only the site deploy as optional', () => {
    const optional = RELEASE_STEPS.filter((s) => s.optional).map((s) => s.id)
    // 官网部署约 5 分钟且大多与发版无关，默认不跑；其它步骤都是发版必需
    expect(optional).toEqual(['site'])
  })
})

describe('parseArgs', () => {
  it('defaults to dry', () => {
    const plan = parseArgs([])
    expect(plan.apply).toBe(false)
    expect(plan.dry).toBe(true)
  })

  it('turns apply on and dry off', () => {
    const plan = parseArgs(['--apply'])
    expect(plan.apply).toBe(true)
    expect(plan.dry).toBe(false)
  })

  it('accepts both --key=value and --key value', () => {
    expect(parseArgs(['--version=1.5.4']).version).toBe('1.5.4')
    expect(parseArgs(['--version', '1.5.4']).version).toBe('1.5.4')
  })

  it('splits comma lists and trims blanks', () => {
    expect(parseArgs(['--only=split, push-gitee']).only).toEqual(['split', 'push-gitee'])
    expect(parseArgs(['--skip=a,,b']).skip).toEqual(['a', 'b'])
  })

  it('reports unknown steps instead of silently doing nothing', () => {
    const plan = parseArgs(['--only=nope'])
    expect(plan.errors.join(' ')).toMatch(/未知步骤：nope/)
  })

  it('reports a value flag without a value', () => {
    // `--from --apply` 里 --from 缺值，不能被当成「从 --apply 开始」
    expect(parseArgs(['--from', '--apply']).errors.join(' ')).toMatch(/--from 需要值/)
  })

  it('rejects a bare positional argument', () => {
    expect(parseArgs(['apply']).errors.join(' ')).toMatch(/多余的参数/)
  })
})

describe('selectSteps', () => {
  const plan = (over: Record<string, unknown> = {}) => ({ ...parseArgs([]), ...over })

  it('drops the optional site step by default', () => {
    const selected = selectSteps(plan()).map((s) => s.id)
    expect(selected).not.toContain('site')
    expect(selected).toContain('download')
  })

  it('adds it back with --with-site', () => {
    expect(selectSteps(plan({ withSite: true })).map((s) => s.id)).toContain('site')
  })

  it('keeps declaration order even when --only lists them backwards', () => {
    const selected = selectSteps(plan({ only: ['split', 'manifest'] })).map((s) => s.id)
    expect(selected).toEqual(['manifest', 'split'])
  })

  it('applies --from inclusively', () => {
    const selected = selectSteps(plan({ from: 'push-github' })).map((s) => s.id)
    expect(selected[0]).toBe('push-github')
    expect(selected).not.toContain('split')
  })

  it('lets --skip win over --only', () => {
    const selected = selectSteps(plan({ only: ['split', 'push-github'], skip: ['push-github'] })).map(
      (s) => s.id,
    )
    expect(selected).toEqual(['split'])
  })
})

describe('validateProductVersion', () => {
  it('accepts a product version', () => {
    expect(validateProductVersion('1.5.4').ok).toBe(true)
  })

  it('refuses a dev version', () => {
    // 开发版进了发布链路 = 所有用户被推上自测包
    expect(validateProductVersion('1.5.4-dev.3').ok).toBe(false)
  })

  it('refuses anything that is not x.y.z', () => {
    expect(validateProductVersion('v1.5.4').ok).toBe(false)
    expect(validateProductVersion('').ok).toBe(false)
    expect(validateProductVersion('1.5').ok).toBe(false)
  })
})

describe('buildCommands', () => {
  const plan = (over: Record<string, unknown> = {}) => ({
    ...parseArgs([]),
    version: '1.5.4',
    user: 'root',
    server: 'medpilot.cc',
    ...over,
  })
  const byId = (commands: ReturnType<typeof buildCommands>, id: string) =>
    commands.find((c) => c.id === id)!

  it('runs the read-only scripts for real in DRY mode', () => {
    const commands = buildCommands(plan())
    expect(byId(commands, 'manifest').args).toContain('--check')
    expect(byId(commands, 'push-github').args).toContain('--dry')
    expect(byId(commands, 'split').args).toEqual([])
    expect(byId(commands, 'split').dryRuns).toBe(true)
  })

  it('prints the deploy command instead of running it in DRY mode', () => {
    // deploy-desktop-release.ps1 没有预演开关，DRY 下只能打印
    const download = byId(buildCommands(plan()), 'download')
    expect(download.dryRuns).toBe(false)
    expect(download.args).toContain('1.5.4')
  })

  it('lets deploy-site.ps1 rehearse with -WhatIf', () => {
    const site = byId(buildCommands(plan({ withSite: true })), 'site')
    expect(site.dryRuns).toBe(true)
    expect(site.args).toContain('-WhatIf')
  })

  it('passes --force to gitee only when applying', () => {
    // split 每次重建都是全新 squash 提交，非 --force 必然 non-fast-forward
    expect(byId(buildCommands(plan()), 'push-gitee').args).toContain('--dry')
    const applying = buildCommands({ ...plan(), apply: true, dry: false })
    expect(byId(applying, 'push-gitee').args).toContain('--force')
  })

  it('rebuilds the split branches with --force only when applying', () => {
    const applying = buildCommands({ ...plan(), apply: true, dry: false, allowDirty: true })
    expect(byId(applying, 'split').args).toEqual(['--apply', '--force', '--allow-dirty'])
  })

  it('skips the upload steps when deploy credentials are missing', () => {
    const commands = buildCommands(plan({ user: '', server: '', withSite: true }))
    expect(byId(commands, 'download').skip).toMatch(/部署凭据/)
    expect(byId(commands, 'site').skip).toMatch(/部署凭据/)
  })

  it('skips the GitHub release when the open-source version is unknown', () => {
    expect(byId(buildCommands(plan()), 'github-release').skip).toMatch(/开源线版本/)
  })

  it('pins the open-source version when splitting', () => {
    // 产品版跟到 2.0.0 后 minor 位推不出目标号（minor − 2 < 0），必须显式钉
    const commands = buildCommands(plan({ openVersion: '1.3.4' }))
    expect(byId(commands, 'split').args).toContain('--open-source-version=1.3.4')
  })

  it('targets the open-source version, not the product version, for the release tag', () => {
    // 开源仓的 tag 必须落后产品版，用产品号会直接把落差抹平
    const release = byId(buildCommands(plan({ openVersion: '1.3.5' })), 'github-release')
    expect(release.args).toContain('--version=1.3.5')
    expect(release.args).toContain('--files=0')
  })

  it('uploads assets to the open-source release instead of the product one', () => {
    // 资产挂在 v1.3.4 的 Release 上，文件名也得是 1.3.4；用产品号会 404 / 缺文件
    const assets = byId(buildCommands(plan({ openVersion: '1.3.4', hasOpenArtifacts: true })), 'assets')
    expect(assets.args).toContain('--version=1.3.4')
    expect(assets.skip).toBeUndefined()
  })

  it('skips assets when this machine has no build of the open-source version', () => {
    const assets = byId(buildCommands(plan({ openVersion: '1.3.4', hasOpenArtifacts: false })), 'assets')
    expect(assets.skip).toMatch(/Pilot-1\.3\.4/)
  })

  it('falls back to the detected split version', () => {
    const release = byId(buildCommands(plan({ detectedOpenVersion: '1.3.4' })), 'github-release')
    expect(release.args).toContain('--version=1.3.4')
  })
})

describe('formatCommand', () => {
  it('renders node and powershell steps the way a person would type them', () => {
    const commands = buildCommands({ ...parseArgs([]), version: '1.5.4', user: 'root', server: 'h' })
    expect(formatCommand(commands.find((c) => c.id === 'manifest')!)).toBe(
      'node pilot/scripts/refresh-desktop-manifest.mjs --version 1.5.4 --check',
    )
    expect(formatCommand(commands.find((c) => c.id === 'download')!)).toMatch(
      /^powershell -NoProfile -ExecutionPolicy Bypass -File pilot\/scripts\/deploy-desktop-release\.ps1 /,
    )
  })
})

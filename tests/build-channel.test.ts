import { describe, expect, it } from 'vitest'
import {
  CHANNEL_ENV,
  DEV_APP_ID,
  DEV_OUTPUT_DIR,
  DEV_PRODUCT_NAME,
  PRODUCTION_APP_ID,
  PRODUCTION_PRODUCT_NAME,
  appIdOf,
  deviceIdForChannel,
  deviceNameForChannel,
  devVersionOf,
  isDevChannel,
  productNameOf,
  resolveBuildChannel,
  titleForChannel,
  versionHasDevTag,
} from '../src/shared/build-channel'

describe('resolveBuildChannel', () => {
  it('treats a version socketed -dev as a dev build even when packaged', () => {
    // 本机装的 dev 版本身就是一个已打包的安装包，只能靠版本后缀认出自己。
    expect(resolveBuildChannel({ version: '1.5.2-dev', isPackaged: true })).toBe('dev')
    expect(resolveBuildChannel({ version: '1.5.2-dev.3', isPackaged: true })).toBe('dev')
  })

  it('treats a packaged release without the suffix as the product build', () => {
    expect(resolveBuildChannel({ version: '1.5.2', isPackaged: true })).toBe('production')
  })

  it('treats a run from source as a dev build', () => {
    expect(resolveBuildChannel({ version: '1.5.2', isPackaged: false })).toBe('dev')
  })

  it('lets the environment override everything', () => {
    expect(
      resolveBuildChannel({ version: '1.5.2-dev', isPackaged: true, env: { [CHANNEL_ENV]: 'production' } }),
    ).toBe('production')
    expect(
      resolveBuildChannel({ version: '1.5.2', isPackaged: true, env: { [CHANNEL_ENV]: ' DEV ' } }),
    ).toBe('dev')
  })

  it('ignores an unknown override instead of guessing', () => {
    expect(
      resolveBuildChannel({ version: '1.5.2', isPackaged: true, env: { [CHANNEL_ENV]: 'beta' } }),
    ).toBe('production')
  })
})

describe('versionHasDevTag', () => {
  it('matches the suffix the packaging script writes', () => {
    expect(versionHasDevTag('1.5.2-dev')).toBe(true)
    expect(versionHasDevTag(' 1.5.2-DEV ')).toBe(true)
    expect(versionHasDevTag('1.5.2')).toBe(false)
    // `develop` is not a dev suffix; a false positive here would hide a release
    // build from its own updater.
    expect(versionHasDevTag('1.5.2-develop')).toBe(false)
  })
})

describe('deviceNameForChannel', () => {
  it('keeps the plain hostname for the product build', () => {
    expect(deviceNameForChannel('DESKTOP-7F2K', 'production')).toBe('DESKTOP-7F2K')
  })

  it('marks the dev build so two installs are told apart on the phone', () => {
    // 同一台机器装两套时 hostname 一样，手机列表里只能靠这个后缀分辨。
    expect(deviceNameForChannel('DESKTOP-7F2K', 'dev')).toBe('DESKTOP-7F2K-dev')
    expect(deviceNameForChannel('  DESKTOP-7F2K  ', 'dev')).toBe('DESKTOP-7F2K-dev')
  })

  it('does not stack the suffix when the hostname already carries it', () => {
    expect(deviceNameForChannel('DESKTOP-7F2K-dev', 'dev')).toBe('DESKTOP-7F2K-dev')
    expect(deviceNameForChannel('DESKTOP-7F2K-DEV', 'dev')).toBe('DESKTOP-7F2K-DEV')
  })
})

describe('deviceIdForChannel', () => {
  const uuid = '85677b4d-50d8-4383-bbe9-dd1c9b01f364'

  it('keeps the stored id untouched for the product build', () => {
    expect(deviceIdForChannel(uuid, 'production')).toBe(uuid)
  })

  it('derives a separate id for the dev build so the phone stops merging the two', () => {
    // 手机端以 deviceId 作为 storage key：同值时两套安装被当成一台电脑，
    // 后配对的会覆盖前一个的 room（「之前连上了、现在连不上」）。
    expect(deviceIdForChannel(uuid, 'dev')).toBe(`${uuid}-dev`)
    expect(deviceIdForChannel(uuid, 'dev')).not.toBe(deviceIdForChannel(uuid, 'production'))
  })

  it('does not stack the suffix once the derived id is written back to disk', () => {
    // 派生值会被 saveNow() 写回 companion.json，下次启动读到的已带后缀。
    expect(deviceIdForChannel(`${uuid}-dev`, 'dev')).toBe(`${uuid}-dev`)
    expect(deviceIdForChannel(`${uuid}-DEV`, 'dev')).toBe(`${uuid}-DEV`)
    expect(deviceIdForChannel(`  ${uuid}  `, 'dev')).toBe(`${uuid}-dev`)
  })
})

describe('devVersionOf', () => {
  it('appends the suffix once', () => {
    expect(devVersionOf('1.5.2')).toBe('1.5.2-dev')
    expect(devVersionOf('1.5.2-dev')).toBe('1.5.2-dev')
  })

  it('drops an existing pre-release tag so the result stays valid semver', () => {
    expect(devVersionOf('1.5.2-beta.3')).toBe('1.5.2-dev')
  })
})

describe('channel identity', () => {
  it('keeps the two builds apart in every place the OS looks', () => {
    expect(appIdOf('dev')).toBe(DEV_APP_ID)
    expect(appIdOf('production')).toBe(PRODUCTION_APP_ID)
    expect(appIdOf('dev')).not.toBe(appIdOf('production'))
    expect(productNameOf('dev')).toBe(DEV_PRODUCT_NAME)
    expect(productNameOf('production')).toBe(PRODUCTION_PRODUCT_NAME)
    // 安装目录、userData 目录、快捷方式名都由 productName 推导，名字不同才不会互相覆盖。
    expect(productNameOf('dev')).not.toBe(productNameOf('production'))
  })

  it('writes dev artifacts outside the release folder', () => {
    expect(DEV_OUTPUT_DIR).not.toBe('release')
    expect(isDevChannel('dev')).toBe(true)
    expect(isDevChannel('production')).toBe(false)
  })
})

describe('titleForChannel', () => {
  it('leaves the product title untouched', () => {
    expect(titleForChannel('Pilot', 'production')).toBe('Pilot')
    expect(titleForChannel('Pilot · 报告.md', 'production')).toBe('Pilot · 报告.md')
  })

  it('renames the page title so two installs are told apart', () => {
    // 页面 <title> 会覆盖窗口标题：dev 版不换前缀，任务栏里两个窗口都叫 Pilot。
    expect(titleForChannel('Pilot', 'dev')).toBe(DEV_PRODUCT_NAME)
    expect(titleForChannel('Pilot · 报告.md', 'dev')).toBe('Pilot Dev · 报告.md')
  })

  it('does not double the name when the title already says Dev', () => {
    expect(titleForChannel(DEV_PRODUCT_NAME, 'dev')).toBe(DEV_PRODUCT_NAME)
    expect(titleForChannel('Pilot Dev · 报告.md', 'dev')).toBe('Pilot Dev · 报告.md')
  })

  it('only rewrites a leading Pilot, never a name that merely contains it', () => {
    expect(titleForChannel('Pilotage.md', 'dev')).toBe('Pilotage.md')
    expect(titleForChannel('报告 · Pilot.md', 'dev')).toBe('报告 · Pilot.md')
  })
})

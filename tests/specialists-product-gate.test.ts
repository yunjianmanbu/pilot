import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { specialistsEnabledFor } from '../src/shared/build-channel'
import { setSpecialistsEnabled, specialistsEnabled } from '../src/main/specialists-gate'

/**
 * 产品版（production 通道）暂时隐藏专员功能，开发版照常开放。
 *
 * 断言盯的是分散在多处、改一处忘另一处的接线：
 *   1. 通道判定只有 dev 为真；
 *   2. 主进程启动时注入一次门禁，IPC 登记、bootstrap 都跟着同一个布尔值；
 *   3. 专员座位与 `specialist` 工具在产品版指向「没有专员」；
 *   4. 渲染层的侧栏入口、面板路由、顶栏标签都跟着 bootstrap 下发的布尔值走。
 */
const here = __dirname
const read = (...parts: string[]) =>
  readFileSync(path.join(here, '..', ...parts), 'utf8')

const mainIndex = read('src', 'main', 'index.ts')
const buildInfo = read('src', 'main', 'build-info.ts')
const ipcIndex = read('src', 'main', 'ipc', 'index.ts')
const settingsIpc = read('src', 'main', 'ipc', 'settings.ts')
const specialistSeat = read('src', 'main', 'agent', 'specialist-seat.ts')
const runner = read('src', 'main', 'agent', 'runner.ts')
const appTsx = read('src', 'renderer', 'src', 'App.tsx')
const sidebar = read('src', 'renderer', 'src', 'components', 'Sidebar.tsx')

describe('构建通道决定专员功能是否开放', () => {
  it('只有 dev 通道开放', () => {
    expect(specialistsEnabledFor('dev')).toBe(true)
    expect(specialistsEnabledFor('production')).toBe(false)
  })

  it('进程级门禁可注入，默认开放（单测与 pilot serve 不经过 index.ts）', () => {
    expect(specialistsEnabled()).toBe(true)
    setSpecialistsEnabled(false)
    expect(specialistsEnabled()).toBe(false)
    setSpecialistsEnabled(true)
    expect(specialistsEnabled()).toBe(true)
  })
})

describe('主进程在产品版启动时注入门禁', () => {
  it('通道判定从 build-info 派生，并在 index.ts 启动时注入', () => {
    expect(buildInfo).toContain('return specialistsEnabledFor(processBuildChannel())')
    expect(mainIndex).toContain('setSpecialistsEnabled(processSpecialistsEnabled());')
  })

  it('IPC 登记与 bootstrap 都跟同一个布尔值走', () => {
    expect(ipcIndex).toContain('if (specialistsEnabled()) registerSpecialistIpc(ctx)')
    expect(settingsIpc).toContain('specialists: specialistsEnabled(),')
  })
})

describe('主进程在产品版不提供专员座位与工具', () => {
  it('resolveSeat 在门禁关闭时返回 null', () => {
    expect(specialistSeat).toContain('if (!specialistsEnabled()) return null')
  })

  it('specialist 工具不下发给模型', () => {
    expect(runner).toContain('import { specialistsEnabled } from \'../specialists-gate\'')
    expect(runner).toContain('if (!review && !specialistsEnabled()) {')
    expect(runner).toContain('tool.name !== SPECIALIST')
  })
})

describe('渲染层在产品版不显示专员入口与页面', () => {
  it('App 从 bootstrap 拿到布尔值，并用它挡住入口、路由、顶栏', () => {
    expect(appTsx).toContain('setSpecialistsEnabled(data.specialists);')
    expect(appTsx).toContain('if (next === "specialists" && !specialistsEnabled) return;')
    expect(appTsx).toContain('if (!specialistsEnabled && view === "specialists") applyView("chat");')
    expect(appTsx).toContain('specialistsEnabled={specialistsEnabled}')
    expect(appTsx).toContain(': view === "specialists" && specialistsEnabled')
    expect(appTsx).toContain(') : view === "specialists" && specialistsEnabled ? (')
    expect(appTsx).toContain('setSpecialistList([]);')
  })

  it('Sidebar 的「专员」入口按开关收窄', () => {
    expect(sidebar).toContain('specialistsEnabled?: boolean')
    expect(sidebar).toContain('...(specialistsEnabled')
    expect(sidebar).toContain("key: 'specialists'")
  })
})

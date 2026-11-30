import { describe, expect, it } from 'vitest'
import { installDirReaches, startsWithIgnoringCase as mjsStartsWith } from '../scripts/lib/build-channels.mjs'
import {
  describeKillScope,
  dirOf,
  installDirOf,
  planKillScope,
  startsWithIgnoringCase,
} from '../src/main/update/kill-scope'

/**
 * 这组用例锁的是 2026-11-30 那次事故：产品版增量更新静默跑 NSIS 安装器，
 * 它把「路径以 `$INSTDIR` 开头」的进程全部 Stop-Process，而 `$INSTDIR` 是
 * `…\Programs\Pilot`（无尾部分隔符）。开发版叫 `PilotDev` 时装在
 * `…\Programs\PilotDev`，于是连同正在跑的那一轮一起被杀掉。
 */
describe('installer kill scope', () => {
  const productDir = 'C:\\Users\\me\\AppData\\Local\\Programs\\Pilot'
  const productExe = `${productDir}\\Pilot.exe`

  it('counts every process under the install dir as its own', () => {
    const scope = planKillScope({
      installDir: productDir,
      processes: [
        { pid: 100, path: productExe },
        { pid: 101, path: `${productDir}\\resources\\child.exe` },
        { pid: 900, path: 'C:\\Windows\\explorer.exe' },
      ],
    })
    expect(scope.hits.map((entry) => entry.pid)).toEqual([100, 101])
    expect(scope.foreign).toEqual([])
    expect(scope.includesSelf).toBe(false)
  })

  it('reports a sibling install whose path starts with the install dir as foreign', () => {
    // 旧开发版的目录名：`Programs\PilotDev` 以 `Programs\Pilot` 开头。
    const scope = planKillScope({
      installDir: productDir,
      processes: [
        { pid: 100, path: productExe },
        { pid: 200, path: 'C:\\Users\\me\\AppData\\Local\\Programs\\PilotDev\\PilotDev.exe' },
      ],
    })
    expect(scope.hits.map((entry) => entry.pid)).toEqual([100, 200])
    expect(scope.foreign.map((entry) => entry.pid)).toEqual([200])
    expect(describeKillScope(scope)).toContain('PilotDev')
  })

  it('leaves the renamed dev install alone', () => {
    // 现在的开发版目录是 `Programs\DevPilot`：与产品版互不为前缀。
    const scope = planKillScope({
      installDir: productDir,
      processes: [
        { pid: 100, path: productExe },
        { pid: 200, path: 'C:\\Users\\me\\AppData\\Local\\Programs\\DevPilot\\DevPilot.exe' },
      ],
    })
    expect(scope.hits.map((entry) => entry.pid)).toEqual([100])
    expect(scope.foreign).toEqual([])
  })

  it('answers whether the update would kill the process asking', () => {
    const scope = planKillScope({
      installDir: 'C:\\Users\\me\\AppData\\Local\\Programs\\PilotDev',
      processes: [
        { pid: 7, path: 'C:\\Users\\me\\AppData\\Local\\Programs\\Pilot\\Pilot.exe' },
        { pid: 12, path: 'C:\\Users\\me\\AppData\\Local\\Programs\\PilotDev\\PilotDev.exe' },
      ],
      selfPid: 12,
    })
    // 开发版的安装器只会停掉自己目录里的进程：pid 7 不在它的 $INSTDIR 下。
    expect(scope.hits.map((entry) => entry.pid)).toEqual([12])
    expect(scope.includesSelf).toBe(true)
  })

  it('matches the NSIS comparison: case-insensitive, no path boundary', () => {
    expect(startsWithIgnoringCase(productDir, productExe.toUpperCase())).toBe(true)
    // 加不加尾部分隔符都是纯字符串比较：这里断言字面行为，防止有人给它补上路径边界判断。
    expect(startsWithIgnoringCase(`${productDir}\\`, productExe)).toBe(true)
    expect(startsWithIgnoringCase('C:\\other\\Pilot', productExe)).toBe(false)
    // 与出包闸门用的 .mjs 实现逐字一致。
    expect(mjsStartsWith(`${productDir}`, productExe)).toBe(true)
  })

  it('ignores processes whose path cannot be read', () => {
    const scope = planKillScope({
      installDir: productDir,
      processes: [{ pid: 5 }, { pid: 6, path: '' }],
    })
    expect(scope.hits).toEqual([])
  })

  it('splits directories without depending on the host platform separator', () => {
    expect(dirOf('C:\\Users\\me\\AppData\\Local\\Programs\\Pilot\\Pilot.exe')).toBe(productDir)
    expect(dirOf('/opt/pilot/Pilot')).toBe('/opt/pilot')
    expect(dirOf('C:\\Users\\me\\AppData\\Local\\Programs\\Pilot')).toBe(
      'C:\\Users\\me\\AppData\\Local\\Programs',
    )
    expect(installDirOf(productExe)).toBe(productDir)
  })
})

/**
 * `scripts/lib/build-channels.mjs`（出包闸门用）与 `src/main/update/kill-scope.ts`
 * （更新前预演用）是同一判据的两份实现：.mjs 给构建脚本，.ts 进主进程。两者一旦
 * 漂移，闸门放行的名字会在更新时杀掉别人。用同一批样例把行为对齐。
 */
describe('kill-scope parity with the packaging gate', () => {
  const cases: Array<[string, string]> = [
    ['C:\\Users\\me\\AppData\\Local\\Programs\\Pilot', 'C:\\Users\\me\\AppData\\Local\\Programs\\Pilot\\Pilot.exe'],
    ['C:\\Users\\me\\AppData\\Local\\Programs\\Pilot', 'C:\\Users\\me\\AppData\\Local\\Programs\\PilotDev\\PilotDev.exe'],
    ['C:\\Users\\me\\AppData\\Local\\Programs\\Pilot', 'C:\\Users\\me\\AppData\\Local\\Programs\\DevPilot\\DevPilot.exe'],
    ['C:\\Users\\me\\AppData\\Local\\Programs\\Pilot DEV', 'C:\\Users\\me\\AppData\\Local\\Programs\\Pilot Dev\\Pilot Dev.exe'],
  ]

  it.each(cases)('%s vs %s', (installDir, processPath) => {
    const mine = startsWithIgnoringCase(installDir, processPath)
    const gate = installDirReaches(installDir, processPath)
    expect(mine).toBe(gate)
    expect(planKillScope({ installDir, processes: [{ pid: 1, path: processPath }] }).hits).toHaveLength(
      mine ? 1 : 0,
    )
  })
})

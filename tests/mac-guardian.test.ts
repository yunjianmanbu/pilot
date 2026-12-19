// macOS 守护（LaunchAgent）：按通道区分 label、plist 内容完整、非 macOS/未打包不安装。
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildGuardianPlist,
  buildGuardianScript,
  guardianLabelFor,
  guardianLogPaths,
  guardianPlistPath,
  macAppBundlePath,
} from '../src/main/mac-guardian'

/** 把 plist 的 XML 文本转义还原，便于直接对 shell 脚本正文断言。 */
function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

describe('mac-guardian', () => {
  it('产品版与开发版各自一个 LaunchAgent label，互不覆盖', () => {
    expect(guardianLabelFor('production')).toBe('com.pilot.agent.guardian')
    expect(guardianLabelFor('dev')).toBe('com.pilot.agent.dev.guardian')
  })

  it('plist 写进 ~/Library/LaunchAgents，日志按通道分开', () => {
    const home = '/Users/tester'
    // 用 join 拼期望值：这个单测在 Windows 上也跑，路径分隔符跟着平台走。
    expect(guardianPlistPath('com.pilot.agent.dev.guardian', home)).toBe(
      join(home, 'Library', 'LaunchAgents', 'com.pilot.agent.dev.guardian.plist'),
    )
    expect(guardianLogPaths('dev', home).out).toBe(
      join(home, 'Library', 'Logs', 'pilot-dev-guardian.log'),
    )
    expect(guardianLogPaths('production', home).out).toBe(
      join(home, 'Library', 'Logs', 'pilot-guardian.log'),
    )
  })

  it('打包后的 app.asar 路径还原成 .app 包路径', () => {
    expect(
      macAppBundlePath('/Applications/Pilot Dev.app/Contents/Resources/app.asar'),
    ).toBe('/Applications/Pilot Dev.app')
    expect(macAppBundlePath('/Applications/Pilot.app')).toBe('/Applications/Pilot.app')
  })

  it('plist 用 /bin/sh -c 包装 open -W，KeepAlive 拉起，带节流与日志', () => {
    const plist = buildGuardianPlist({
      label: 'com.pilot.agent.guardian',
      appPath: '/Applications/Pilot.app',
      logPath: '/Users/t/Library/Logs/pilot-guardian.log',
      errPath: '/Users/t/Library/Logs/pilot-guardian.err.log',
      plistPath: '/Users/t/Library/LaunchAgents/com.pilot.agent.guardian.plist',
      uid: 501,
    })
    expect(plist).toContain('<string>com.pilot.agent.guardian</string>')
    expect(plist).toContain('<string>/bin/sh</string>')
    expect(plist).toContain('<string>-c</string>')
    expect(plist).toContain('<key>RunAtLoad</key>')
    expect(plist).toContain('<key>KeepAlive</key>')
    expect(plist).toContain('<key>ThrottleInterval</key>')
    expect(plist).toContain('pilot-guardian.err.log')
    const body = unescapeXml(plist)
    expect(body).toContain("if [ -d '/Applications/Pilot.app' ]; then exec /usr/bin/open -W -a '/Applications/Pilot.app'; fi")
  })

  it('应用卸载后（.app 目录不在）脚本删掉自己的 plist 并 bootout 守护 job', () => {
    const script = buildGuardianScript({
      label: 'com.pilot.agent.dev.guardian',
      appPath: '/Applications/Pilot Dev.app',
      plistPath: '/Users/t/Library/LaunchAgents/com.pilot.agent.dev.guardian.plist',
      uid: 501,
    })
    // 单测在 Windows 上也跑，断言只用 POSIX 字面量拼出的文本，不真的执行。
    const lines = script.split('\n')
    expect(lines[0]).toBe(
      "if [ -d '/Applications/Pilot Dev.app' ]; then exec /usr/bin/open -W -a '/Applications/Pilot Dev.app'; fi",
    )
    expect(lines).toContain("/bin/rm -f '/Users/t/Library/LaunchAgents/com.pilot.agent.dev.guardian.plist'")
    expect(lines.some((line) => line.startsWith("/bin/launchctl bootout 'gui/501/com.pilot.agent.dev.guardian'"))).toBe(
      true,
    )
  })

  it('路径里的单引号仍能拼成合法的 shell 字面量', () => {
    const script = buildGuardianScript({
      label: 'l',
      appPath: "/Users/o'brien/Pilot.app",
      plistPath: "/Users/o'brien/Library/LaunchAgents/l.plist",
      uid: 501,
    })
    expect(script).toContain("if [ -d '/Users/o'\\''brien/Pilot.app' ]")
    expect(script).toContain("/bin/rm -f '/Users/o'\\''brien/Library/LaunchAgents/l.plist'")
  })

  it('路径里的 XML 特殊字符被转义', () => {
    const plist = buildGuardianPlist({
      label: 'l',
      appPath: '/Users/a&b/Pilot.app',
      logPath: '/tmp/<out>.log',
      errPath: '/tmp/x.log',
    })
    expect(plist).toContain('/Users/a&amp;b/Pilot.app')
    expect(plist).toContain('/tmp/&lt;out&gt;.log')
  })
})

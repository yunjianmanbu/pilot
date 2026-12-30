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

  it('plist 用 /bin/sh -c 包装守护脚本，KeepAlive 拉起，带节流与日志', () => {
    const plist = buildGuardianPlist({
      label: 'com.pilot.agent.guardian',
      appPath: '/Applications/Pilot.app',
      logPath: '/Users/t/Library/Logs/pilot-guardian.log',
      errPath: '/Users/t/Library/Logs/pilot-guardian.err.log',
      plistPath: '/Users/t/Library/LaunchAgents/com.pilot.agent.guardian.plist',
      uid: 501,
      heartbeatPath: '/Users/t/Library/Application Support/Pilot/logs/event-loop-heartbeat',
    })
    expect(plist).toContain('<string>com.pilot.agent.guardian</string>')
    expect(plist).toContain('<string>/bin/sh</string>')
    expect(plist).toContain('<string>-c</string>')
    expect(plist).toContain('<key>RunAtLoad</key>')
    expect(plist).toContain('<key>KeepAlive</key>')
    expect(plist).toContain('<key>ThrottleInterval</key>')
    expect(plist).toContain('pilot-guardian.err.log')
    const body = unescapeXml(plist)
    expect(body).toContain("APP='/Applications/Pilot.app'")
    expect(body).toContain("/usr/bin/open -W -a \"$APP\"")
    expect(body).toContain("HEARTBEAT='/Users/t/Library/Application Support/Pilot/logs/event-loop-heartbeat'")
  })

  it('应用卸载后（.app 目录不在）脚本删掉自己的 plist 并 bootout 守护 job', () => {
    const script = buildGuardianScript({
      label: 'com.pilot.agent.dev.guardian',
      appPath: '/Applications/Pilot Dev.app',
      plistPath: '/Users/t/Library/LaunchAgents/com.pilot.agent.dev.guardian.plist',
      uid: 501,
      heartbeatPath: '/Users/t/Library/Application Support/Pilot Dev/logs/event-loop-heartbeat',
    })
    // 单测在 Windows 上也跑，断言只用 POSIX 字面量拼出的文本，不真的执行。
    const lines = script.split('\n')
    expect(lines[0]).toBe("APP='/Applications/Pilot Dev.app'")
    expect(lines).toContain("PLIST='/Users/t/Library/LaunchAgents/com.pilot.agent.dev.guardian.plist'")
    expect(lines).toContain("TARGET='gui/501/com.pilot.agent.dev.guardian'")
    expect(lines.some((line) => line.includes('/bin/launchctl bootout "$TARGET"'))).toBe(true)
    expect(lines.some((line) => line.includes('/bin/rm -f "$PLIST"'))).toBe(true)
  })

  it('主进程卡死：心跳过期时先 sample 抓现场再 kill -9，交给循环重新拉起', () => {
    const script = buildGuardianScript({
      label: 'com.pilot.agent.dev.guardian',
      appPath: '/Applications/Pilot Dev.app',
      plistPath: '/Users/t/Library/LaunchAgents/com.pilot.agent.dev.guardian.plist',
      uid: 501,
      heartbeatPath: '/Users/t/Library/Application Support/Pilot Dev/logs/event-loop-heartbeat',
    })
    expect(script).toContain('CHECK=15')
    expect(script).toContain('HANG=90')
    // 只看心跳文件的 mtime：文件不存在（旧版本不写心跳）时什么都不做，不误杀。
    expect(script).toContain('[ -f "$HEARTBEAT" ] || continue')
    expect(script).toContain('/usr/bin/stat -f %m "$HEARTBEAT"')
    expect(script).toContain('[ "$STALE" -ge "$HANG" ] || continue')
    // 目标进程按命令行前缀认定为主程序，排除脚本自身与 helper。
    expect(script).toContain('case "$(/bin/ps -ww -o command= -p "$CANDIDATE" 2>/dev/null)" in')
    // 先采样、再强杀，顺序不能反：反了就只剩一个空现场。
    const sampleAt = script.indexOf('/usr/bin/sample "$PID"')
    const killAt = script.indexOf('/bin/kill -9 "$PID"')
    expect(sampleAt).toBeGreaterThan(-1)
    expect(killAt).toBeGreaterThan(sampleAt)
    expect(script).toContain(`-file "$DUMP/hang-$(/bin/date +%Y%m%d-%H%M%S).txt"`)
  })

  it('心跳检查间隔与卡死阈值可覆盖，且阈值不会小于检查间隔', () => {
    const base = {
      label: 'l',
      appPath: '/Applications/Pilot.app',
      plistPath: '/Users/t/Library/LaunchAgents/l.plist',
      uid: 501,
      heartbeatPath: '/Users/t/Library/Application Support/Pilot/logs/event-loop-heartbeat',
    }
    const custom = buildGuardianScript({ ...base, checkSeconds: 5, hangSeconds: 30, dumpDir: '/tmp/dumps' })
    expect(custom).toContain('CHECK=5')
    expect(custom).toContain('HANG=30')
    expect(custom).toContain("DUMP='/tmp/dumps'")
    const clamped = buildGuardianScript({ ...base, checkSeconds: 20, hangSeconds: 5 })
    expect(clamped).toContain('HANG=20')
  })

  it('路径里的单引号仍能拼成合法的 shell 字面量', () => {
    const script = buildGuardianScript({
      label: 'l',
      appPath: "/Users/o'brien/Pilot.app",
      plistPath: "/Users/o'brien/Library/LaunchAgents/l.plist",
      uid: 501,
      heartbeatPath: "/Users/o'brien/Library/Application Support/Pilot/logs/event-loop-heartbeat",
    })
    expect(script).toContain("APP='/Users/o'\\''brien/Pilot.app'")
    expect(script).toContain("PLIST='/Users/o'\\''brien/Library/LaunchAgents/l.plist'")
  })

  it('路径里的 XML 特殊字符被转义', () => {
    const plist = buildGuardianPlist({
      label: 'l',
      appPath: '/Users/a&b/Pilot.app',
      logPath: '/tmp/<out>.log',
      errPath: '/tmp/x.log',
      heartbeatPath: '/tmp/hb',
    })
    expect(plist).toContain('/Users/a&amp;b/Pilot.app')
    expect(plist).toContain('/tmp/&lt;out&gt;.log')
  })
})

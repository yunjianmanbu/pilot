// mac 的 .pkg 与运行期安装共用同一份 LaunchAgent：这里锁住「进 pkg 负载的那份 plist」
// 与「应用里点安装时写出去的那份 plist」逐字符一致。两边任意一处改了字段而另一处没跟上，
// 用户就会碰上一个能装但连不上的代理（或反之），而且只在真机锁屏时才看得出来。
import { describe, expect, it } from 'vitest'
import {
  buildProxyProgram,
  proxyPlistXml,
  PROXY_LABEL,
  PROXY_LOG_PATH,
} from '../src/main/plugins/mac-session-proxy'
import {
  AGENT_LABEL,
  AGENT_PLIST_INSTALL_PATH,
  AGENT_TOKEN_PATH,
  launchAgentPlistXml,
  pkgFileName,
  postinstallScript,
} from '../scripts/build-mac-pkg.mjs'

describe('mac pkg 里的 LaunchAgent 与运行期安装一致', () => {
  it('plist 与 proxyPlistXml(打包路径) 逐字符相同', () => {
    const runtime = proxyPlistXml(
      buildProxyProgram({
        execPath: '/Applications/Pilot.app/Contents/MacOS/Pilot',
        packaged: true,
        appPath: '/Applications/Pilot.app/Contents/Resources/app.asar',
      }),
    )
    expect(launchAgentPlistXml()).toBe(runtime)
  })

  it('Label 与日志路径跟宿主侧同一份，不是各写各的', () => {
    expect(AGENT_LABEL).toBe(PROXY_LABEL)
    expect(launchAgentPlistXml()).toContain(`<string>${PROXY_LOG_PATH}</string>`)
    expect(AGENT_PLIST_INSTALL_PATH).toBe(`/Library/LaunchAgents/${AGENT_LABEL}.plist`)
  })

  it('激活的是 /Applications 下的应用本体，不带 checkout 路径', () => {
    const xml = launchAgentPlistXml()
    expect(xml).toContain('<string>/Applications/Pilot.app/Contents/MacOS/Pilot</string>')
    expect(xml).toContain('<string>--session-proxy</string>')
    expect(xml).toContain('<string>LoginWindow</string>')
    expect(xml).toContain('<string>Aqua</string>')
  })

  it('postinstall 建 token、装 plist、load 并 kickstart，任何一步失败都不拦安装', () => {
    const script = postinstallScript()
    expect(script.startsWith('#!/bin/sh\n')).toBe(true)
    expect(script).toContain(AGENT_PLIST_INSTALL_PATH)
    expect(script).toContain(AGENT_TOKEN_PATH)
    expect(script).toContain('launchctl load -w -F "$PLIST"')
    expect(script).toContain('launchctl kickstart -k "gui/$CONSOLE_UID/$LABEL"')
    expect(script.trimEnd().endsWith('exit 0')).toBe(true)
    // 安装器不该因为 launchctl 的返回码把整次安装判成失败
    expect(script).not.toContain('set -e')
  })

  it('产物名与 electron-builder 的 artifactName 规则同形', () => {
    expect(pkgFileName('2.8.1', 'arm64')).toBe('Pilot-2.8.1-mac-arm64.pkg')
    expect(pkgFileName('2.8.1', 'x64')).toBe('Pilot-2.8.1-mac-x64.pkg')
  })
})

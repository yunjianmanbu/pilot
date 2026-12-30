/**
 * 中继控制台展示用的本机信息：设备型号（主机名）、系统版本、客户端版本。
 *
 * 走中继的每条连接都会在 relay.hello 里带上这份信息，中继器只把它当展示文本，
 * 不参与鉴权；字段都是本机可公开的标识，不含用户名、路径之类的东西。
 */
import os from 'node:os'

let appVersion = ''

/** 主进程启动时调用一次：知道应用版本后控制台才能显示「Pilot x.y.z」。 */
export function setRelayAppVersion(version: string): void {
  appVersion = String(version || '').trim().slice(0, 24)
}

export interface RelayDeviceInfo {
  model: string
  platform: string
  system: string
  app: string
}

function systemLabel(): string {
  const platform = os.platform()
  const release = os.release()
  if (platform === 'darwin') return `macOS ${release}`
  if (platform === 'win32') return `Windows ${release}`
  return `${os.type()} ${release}`.trim()
}

export function relayDeviceInfo(): RelayDeviceInfo {
  // macOS 的主机名常带 `.local` 后缀，控制台里用不到。
  const model = os.hostname().replace(/\.local$/i, '').slice(0, 60)
  return {
    model,
    platform: os.platform().slice(0, 24),
    system: systemLabel().slice(0, 60),
    app: appVersion ? `Pilot ${appVersion}` : '',
  }
}

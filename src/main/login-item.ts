// 开机自启：系统级的「登录后自动启动 Pilot」。
//
// 只对安装版生效：开发模式（`app.isPackaged === false`）注册的会是
// `node_modules/electron/dist/electron.exe`，下次开机拉起一个没有入口参数的
// Electron，既起不来也删不干净。`pilot serve` 用的 app 是 shim，没有这两个方法，
// 同样跳过。
import { app } from 'electron'

/** 当前宿主能不能管理自启项。 */
export function canManageLoginItem(): boolean {
  return app.isPackaged && typeof app.setLoginItemSettings === 'function'
}

/**
 * 按设置写入系统的自启注册。返回 false 表示没写（开发模式 / 宿主不支持 /
 * 系统调用失败），调用方据此决定要不要提示。
 */
export function applyLoginItemEnabled(enabled: boolean): boolean {
  if (!canManageLoginItem()) return false
  try {
    // Windows 写 HKCU Run、macOS 走登录项；两边都指向当前可执行文件，
    // 升级安装换了路径时下一次启动会再写一遍。
    app.setLoginItemSettings({ openAtLogin: enabled })
    return true
  } catch {
    return false
  }
}

/**
 * 系统里实际注册的值。用户可能在任务管理器里手动禁用过自启，所以这里读系统
 * 而不是读设置；读不到时回退到保存的期望值。
 */
export function loginItemEnabled(fallback: boolean): boolean {
  if (!canManageLoginItem()) return fallback
  try {
    return app.getLoginItemSettings().openAtLogin
  } catch {
    return fallback
  }
}

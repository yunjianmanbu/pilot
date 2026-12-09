/**
 * 文档窗口的标签页集合：纯函数，不碰 Electron。
 *
 * 一个独立预览窗口现在承载多个文件，主进程只需要维护「有哪些标签、当前是哪个」。
 * 把它抽成不依赖窗口对象的一份逻辑，追加/切换/关闭的顺序才能被单测直接覆盖——
 * 这些顺序正是用户会立刻察觉的地方（关掉当前标签后应该落到相邻的那个）。
 *
 * Windows 与 macOS 的路径大小写不敏感，Linux 敏感，所以去重键按平台归一化：
 * 同一个文件用两种大小写打开两次，在 Windows 上必须是同一个标签。
 */

import type { DocumentTabInfo, DocumentTabsView } from '../shared/types'

export interface DocumentTab {
  /** 绝对路径：用户打开过的工作区（已 realpath）。 */
  workspace: string
  /** 工作区内的相对路径，正斜杠或反斜杠都接受。 */
  relativePath: string
}
export interface DocumentTabsState {
  tabs: DocumentTab[]
  /** 当前标签的下标；`tabs` 为空时为 0。 */
  active: number
}

/** 一次预览能并排比较的文件数上限：再多，标签栏本身就看不清了。 */
export const MAX_DOCUMENT_TABS = 12

function slash(value: string): string {
  return value.replace(/\\/g, '/')
}

function caseInsensitive(platform: string): boolean {
  return platform === 'win32' || platform === 'darwin'
}

/** 去重键：工作区 + 相对路径，按平台决定是否忽略大小写。 */
export function documentTabKey(
  tab: DocumentTab,
  platform: string = process.platform,
): string {
  const workspace = slash(tab.workspace).replace(/\/+$/, '')
  const relative = slash(tab.relativePath).replace(/^\/+/, '').replace(/\/+$/, '')
  const joined = `${workspace}|${relative}`
  return caseInsensitive(platform) ? joined.toLowerCase() : joined
}

function clampActive(state: DocumentTabsState): DocumentTabsState {
  if (state.tabs.length === 0) return { tabs: [], active: 0 }
  const active = Math.min(Math.max(state.active, 0), state.tabs.length - 1)
  return { tabs: state.tabs, active }
}

/**
 * 追加一个文件并把它切到前台；已经开着就只切换过去。
 *
 * 超过上限时丢掉最早打开的那个（index 0）。丢掉的若正是当前标签，`clampActive`
 * 会把下标收回范围内，所以调用方不需要关心下标是否越界。
 */
export function openTab(
  state: DocumentTabsState,
  tab: DocumentTab,
  options: { platform?: string; limit?: number } = {},
): DocumentTabsState {
  const key = documentTabKey(tab, options.platform)
  const existing = state.tabs.findIndex(
    (entry) => documentTabKey(entry, options.platform) === key,
  )
  if (existing >= 0) return { tabs: state.tabs, active: existing }

  const limit = Math.max(1, options.limit ?? MAX_DOCUMENT_TABS)
  const tabs = [...state.tabs, tab]
  while (tabs.length > limit) tabs.shift()
  return clampActive({ tabs, active: tabs.length - 1 })
}

/** 切到指定标签；越界时保持原状（旧窗口发来的过期下标不应关掉预览）。 */
export function activateTab(state: DocumentTabsState, index: number): DocumentTabsState {
  if (!Number.isInteger(index) || index < 0 || index >= state.tabs.length) return state
  return { tabs: state.tabs, active: index }
}

/**
 * 关闭一个标签，并把当前标签落到「相邻的那个」：关掉当前标签时先试右边
 * （`min(index, 剩余长度 - 1)`），关掉当前标签左边的只把下标记下来减一。
 */
export function closeTab(state: DocumentTabsState, index: number): DocumentTabsState {
  if (!Number.isInteger(index) || index < 0 || index >= state.tabs.length) return state
  const tabs = state.tabs.filter((_, position) => position !== index)
  if (tabs.length === 0) return { tabs: [], active: 0 }
  let active = state.active
  if (index < state.active) active -= 1
  else if (index === state.active) active = Math.min(index, tabs.length - 1)
  return clampActive({ tabs, active })
}

/** 同一份状态给渲染层：文件名与所在目录分开放，两个同名文件才能被区分。 */
export function describeTab(tab: DocumentTab): DocumentTabInfo {
  const relative = slash(tab.relativePath).replace(/^\/+/, '')
  const parts = relative.split('/').filter((part) => part.length > 0)
  const name = parts.length > 0 ? (parts[parts.length - 1] as string) : relative
  const folder = parts.slice(0, -1).join('/')
  return { workspace: tab.workspace, path: tab.relativePath, name, folder }
}

export function describeTabs(state: DocumentTabsState): DocumentTabsView {
  return { tabs: state.tabs.map(describeTab), active: state.active }
}

export type { DocumentTabInfo, DocumentTabsView }

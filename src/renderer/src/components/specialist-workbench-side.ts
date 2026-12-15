/**
 * 专员会话右栏（工作台）的收起状态。
 *
 * 为什么单独一个文件：这是「用户收起来一次，下次进来还是收着的」那类偏好，
 * 必须真落盘；而 localStorage 读取本身没有可断言的动作，所以把读写拆成只依赖
 * `getItem/setItem` 的纯函数，测试可以塞一个内存实现进来验证冷启动回读。
 */

/** 存储键。改它等于让所有用户的选择失效，别随手改。 */
export const WORKBENCH_SIDE_KEY = 'pilot.specialist-workbench.side'

/** 右栏宽度单独一个键：收起状态与宽度是两件事，坏一个不该带走另一个。 */
export const WORKBENCH_WIDTH_KEY = 'pilot.specialist-workbench.width'

/**
 * 宽度的三个固定值。320 是「工作台里的长句子还读得下去」的下限，720 是
 * 「正文还剩得下」的上限；360 是既有的默认值，双击把手回到它。
 *
 * 这几个是阈值不是间距，与块间隔 14px 那套规范无关。
 */
export const WORKBENCH_WIDTH_MIN = 320
export const WORKBENCH_WIDTH_MAX = 720
export const WORKBENCH_WIDTH_DEFAULT = 360

/** 把任意输入夹进可拖范围：拖动、方向键、读回的脏数据都走这一条。 */
export function clampWorkbenchWidth(value: number): number {
  if (!Number.isFinite(value)) return WORKBENCH_WIDTH_DEFAULT
  return Math.min(WORKBENCH_WIDTH_MAX, Math.max(WORKBENCH_WIDTH_MIN, Math.round(value)))
}

/** 只需要这两个方法，`window.localStorage` 天然满足。 */
export type SideStore = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** 默认展开：多数人打开专员会话就是想同时看对话和它手上的资源。 */
export function readWorkbenchSideOpen(store: SideStore): boolean {
  try {
    return store.getItem(WORKBENCH_SIDE_KEY) !== '0'
  } catch {
    return true
  }
}

/**
 * 读回上次的宽度。没存过、存的是脏数据、读盘抛异常，一律回落到默认 360px：
 * 宽度只是排版偏好，不该因为一个坏字符串把右栏挤成一条。
 */
export function readWorkbenchWidth(store: SideStore): number {
  try {
    const raw = store.getItem(WORKBENCH_WIDTH_KEY)
    if (raw === null) return WORKBENCH_WIDTH_DEFAULT
    const parsed = Number.parseFloat(raw)
    if (!Number.isFinite(parsed)) return WORKBENCH_WIDTH_DEFAULT
    return clampWorkbenchWidth(parsed)
  } catch {
    return WORKBENCH_WIDTH_DEFAULT
  }
}

export function writeWorkbenchWidth(width: number, store: SideStore): void {
  try {
    store.setItem(WORKBENCH_WIDTH_KEY, String(clampWorkbenchWidth(width)))
  } catch {
    // 隐私模式等写不进去：这一次拖拽仍然生效，只是下次打开回到默认。
  }
}

export function writeWorkbenchSideOpen(open: boolean, store: SideStore): void {
  try {
    store.setItem(WORKBENCH_SIDE_KEY, open ? '1' : '0')
  } catch {
    // 隐私模式等写不进去：只影响下次默认状态，不影响这一屏。
  }
}

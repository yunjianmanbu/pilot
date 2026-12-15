import type { UpdateStatus } from '../../shared/types'

/** 升级过程中弹框必须一直看得见的两段状态。 */
export type UpgradePhase = 'downloading' | 'installing'

/**
 * 升级进行中不让主窗口被「关掉」。
 *
 * 两种情况都会让用户失去唯一的进度来源：下载阶段弹框收进顶栏、安装阶段
 * 1.5 秒后应用会自行退出。关窗如果照旧收起窗口，体感就是「升级弹框跟着
 * 窗口一起没了」，之后连它到底装没装都不知道。
 *
 * 其余状态（checking / ready / error …）不拦：那时没有进度可看，关窗只是
 * 普通收起。
 */
export function upgradePhaseOf(status: UpdateStatus | undefined | null): UpgradePhase | null {
  if (status === 'downloading') return 'downloading'
  if (status === 'installing') return 'installing'
  return null
}

/** 是否应该拦下这一次关闭。 */
export function upgradeBlocksClose(status: UpdateStatus | undefined | null): boolean {
  return upgradePhaseOf(status) !== null
}

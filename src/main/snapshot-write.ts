import { chmod, copyFile, lstat } from 'node:fs/promises'

/**
 * 把一个快照 blob 写成工作区文件，目标只读或正被占用时也能给出可操作的说法。
 *
 * 为什么单独成一个模块：回退（`checkpoints.ts` 的 `revertPaths` / `restore`）
 * 会写用户自己的文件，不能假定它们可写，而 `checkpoints.ts` 会连带拉起
 * Electron 侧的单例，测试没法只为这段逻辑 import 它。
 *
 * 踩过的坑（真实报告）：资料目录里的 PDF 带 Windows 只读属性，`copyFile` 覆盖
 * 只读目标直接返回 `EPERM: operation not permitted`，整次回退停在一个文件上，
 * 界面上只有一句英文 errno。快照只记 path/size/sha256，不记 mode，所以这里
 * 临时给写入位、写完把原属性还回去——不顺手改用户文件的权限；仍然失败时把
 * code 翻成「关闭占用它的程序后重试」。
 */
export async function writeSnapshotFile(
  source: string,
  target: string,
  rel: string,
): Promise<void> {
  const info = await lstat(target).catch(() => null)
  const originalMode = info !== null && info.isFile() ? info.mode & 0o777 : null
  const wasReadOnly = originalMode !== null && (originalMode & 0o200) === 0
  try {
    // 只读目标先补写入位；被独占打开时 chmod 自己也会 EPERM，归到下面同一句话。
    if (wasReadOnly && originalMode !== null) await chmod(target, originalMode | 0o200)
    await copyFile(source, target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
      throw new Error(
        `无法写回 ${rel}：文件是只读的，或正被其他程序占用（${code}）。请关闭打开它的程序后重试`,
      )
    }
    throw error
  } finally {
    // 只回填写位：原本只读的文件写完还是只读。
    if (wasReadOnly && originalMode !== null) await chmod(target, originalMode).catch(() => {})
  }
}

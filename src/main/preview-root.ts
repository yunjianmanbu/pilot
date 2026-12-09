/**
 * 预览可以读哪个根目录。
 *
 * 这是 `pilot-media` 的唯一权限点。收藏里的文件可能在**另一个**工作区里，
 * 弹出窗口也一样，所以 URL 会带上自己的根（`w/<base64url(root)>/…`）。但一个
 * renderer 能编造的 URL 不能就地变成任意磁盘访问：这里只放行两种根——
 *
 * 1. 当前打开的工作区（URL 不带根时的默认值）；
 * 2. 用户打开过的工作区，以及他收藏过文件所属的工作区。
 *
 * 两者都要先 realpath，比较的是真实路径，所以 `..`、软链接、大小写差异都不会
 * 让一个标记不同的目录混进来。
 */
import { realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

/** 只用到这三个读方法的形状，测试里不用造一整个 Store。 */
export interface PreviewRootSource {
  activeWorkspace(): string | null
  workspaces(): { path: string }[]
  favoriteFiles(): { workspace: string }[]
}

/** 真实目录路径，或 null（不存在、是文件、没权限）。 */
async function realDir(path: string): Promise<string | null> {
  const value = String(path ?? '').trim()
  if (!value) return null
  try {
    const absolute = resolve(value)
    const info = await stat(absolute)
    if (!info.isDirectory()) return null
    return await realpath(absolute)
  } catch {
    return null
  }
}

/** Windows 的路径大小写不敏感，别的平台不是。 */
function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * `workspace` 为 null 时是「当前工作区」；否则只接受上面两类已知根。
 * 返回真实路径，主进程随后仍会让 `resolveExisting` 在这个根里再判一次越界。
 */
export async function previewRootFor(
  source: PreviewRootSource | null | undefined,
  workspace: string | null,
): Promise<string | null> {
  if (!source) return null
  if (!workspace) return realDir(source.activeWorkspace() ?? '')
  const target = await realDir(workspace)
  if (!target) return null
  const known = [
    source.activeWorkspace() ?? '',
    ...source.workspaces().map((entry) => entry.path),
    ...source.favoriteFiles().map((entry) => entry.workspace),
  ]
  for (const candidate of known) {
    const real = await realDir(candidate)
    if (real && samePath(real, target)) return target
  }
  return null
}

/** 同一份判断，给只需要「是/否」的调用方（例如打开预览窗口前的检查）。 */
export async function isPreviewRootAllowed(
  source: PreviewRootSource | null | undefined,
  workspace: string | null,
): Promise<boolean> {
  return (await previewRootFor(source, workspace)) !== null
}

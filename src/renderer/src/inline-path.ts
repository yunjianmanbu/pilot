/**
 * 回复正文里出现的本机路径：认出它、剥掉行号、换算成工作区相对路径。
 *
 * 纯函数，不碰 DOM 也不碰 fs —— 单测在 Node 里直接跑。渲染层只拿它决定
 * 「这段行内代码要不要变成一个可点的按钮」，真正的目录跳转由面板完成。
 */

/**
 * 结尾的 `:12`、`:12:5`、`:12-34`、`#L12`、`#L12-L20` 是行号，不是路径的一部分。
 * 先剥掉再定位，否则 `store.ts:2668` 会被当成一个不存在的文件名。
 */
export function stripLineSuffix(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^`+|`+$/g, '')
    .replace(/^["']|["']$/g, '')
    .replace(/#L\d+(?:-L?\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?(?:-\d+)?$/, '')
}

/** Windows 盘符路径：`E:\a\b.ts`、`E:/a/b.ts`。 */
const WINDOWS_PATH = /^[A-Za-z]:[\\/][^<>:"|?*\r\n]+$/

/** POSIX 绝对路径：至少两段，`/media` 这种单段（多半是路由）不算。 */
const POSIX_PATH = /^\/(?:[^/\s]+\/)+[^/\s]+$/

/**
 * 工作区相对路径：`src/main/store.ts`、`pilot/scripts/x.mjs`。
 *
 * 要求至少一个目录段加一个带扩展名的文件名 —— 这样 `and/or`、`GET/POST`
 * 这类正文里的普通斜杠词不会被误判成路径。
 */
const RELATIVE_PATH = /^(?:\.\/)?(?:[\w@.+-]+\/)+[\w@.+-]+\.[A-Za-z][A-Za-z0-9]{0,7}$/

/**
 * 这段文本看起来像一个本机文件路径吗。
 *
 * 判定故意保守：宁可少认，也不要把正文里的普通代码变成一个点开就报错的按钮。
 */
export function looksLikeLocalPath(text: string): boolean {
  const value = stripLineSuffix(text)
  if (!value || value.length > 300) return false
  // URL 有 scheme，不能当成本机路径。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false
  if (WINDOWS_PATH.test(value)) return value.split(/[\\/]/).filter(Boolean).length >= 2
  if (POSIX_PATH.test(value)) return true
  return RELATIVE_PATH.test(value)
}

/** 统一成 `/` 分隔，并去掉结尾斜杠（盘符大小写保持原样）。 */
function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '')
}

/**
 * 把绝对路径换算成工作区相对路径（`/` 分隔）；不在这个工作区里返回 null。
 *
 * Windows 盘符与目录名大小写不敏感，所以比较用小写，切片仍用原串长度。
 */
export function workspaceRelativeOf(root: string, absolute: string): string | null {
  if (!root || !absolute) return null
  const base = normalizeSlashes(root.trim())
  const target = normalizeSlashes(absolute.trim())
  if (!base || !target) return null
  const baseLower = base.toLowerCase()
  const targetLower = target.toLowerCase()
  if (targetLower === baseLower) return '.'
  if (!targetLower.startsWith(`${baseLower}/`)) return null
  return target.slice(base.length + 1)
}

/**
 * 正文里的一段路径 → 面板可以直接用的工作区相对路径。
 *
 * - 绝对路径：必须落在工作区里，否则返回 null（文件树列不出工作区外的目录）。
 * - 相对路径：原样当作相对路径，存在性交给 `previewFile` 校验。
 */
export function toWorkspacePath(root: string | null, raw: string): string | null {
  const value = stripLineSuffix(raw)
  if (!value) return null
  const absolute = /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/')
  if (!absolute) {
    const relative = value.replace(/^\.\//, '')
    return relative || null
  }
  if (!root) return null
  const relative = workspaceRelativeOf(root, value)
  return relative && relative !== '.' ? relative : null
}

/** 文件所在的目录（相对路径、`/` 分隔）；根目录返回 `.`。 */
export function dirOfRelative(relative: string): string {
  const normalized = relative.replace(/\\/g, '/')
  const at = normalized.lastIndexOf('/')
  return at <= 0 ? '.' : normalized.slice(0, at)
}

/**
 * 按钮上显示的短标签：文件名 + 行号，前面留一级目录便于区分同名文件。
 *
 * 完整路径放在 `title` 里，正文不必为一条路径换行。
 */
export function pathLabel(raw: string): string {
  const value = stripLineSuffix(raw)
  const suffix = /:\d+(?::\d+)?(?:-\d+)?$|#L\d+(?:-L?\d+)?$/i.exec(String(raw ?? '').trim())
  const parts = value.split(/[\\/]/).filter(Boolean)
  const name = parts.length ? parts[parts.length - 1] : value
  const parent = parts.length > 1 ? parts[parts.length - 2] : ''
  const head = parent && parent.length <= 18 ? `${parent}/${name}` : name
  return `${head}${suffix ? suffix[0] : ''}`
}

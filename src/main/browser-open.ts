import { pathToFileURL } from 'node:url'

/**
 * 「用系统默认浏览器打开这个文件」这一步的实际做法。
 *
 * 为什么不直接 `shell.openExternal(fileUrl)` 就完事：本机实测（electron 探针，
 * 十种文件名逐个试）得出的结论很具体——只要 URL 里有中文（文件名或目录名），
 * 它就必定返回 `Failed to open: 系统找不到指定的文件。 (0x2)`；文件明明就在
 * 磁盘上，换成未编码的中文 URL 也一样失败。纯 ASCII 的文件名带空格、#、%、+、&
 * 都正常。用户看到的就是这句英文系统错误，而按钮本身毫无问题。
 *
 * 所以按字符集分幌：URL 非 ASCII 时直接走 `openPath`（跟系统文件关联，
 * .html 的关联程序通常就是浏览器，本机实测中文名一次就成功）；全 ASCII 时仍用
 * `openExternal`，那才是「交给默认浏览器」的语义。两条都不成才报错，报错文本
 * 由调用方翻译成一句能照着做的话。
 *
 * 逻辑独立成一个纯函数，是为了能在单测里把 shell 换成假的，把三条分支都走一遍。
 */

export interface BrowserOpenDeps {
  /** `shell.openExternal`：把 URL 交给默认浏览器，失败时 reject。 */
  openExternal(url: string): Promise<void>
  /** `shell.openPath`：把路径交给系统关联程序，失败时返回错误文本而不是抛错。 */
  openPath(path: string): Promise<string>
  /** 文件此刻是否还存在：兜底前先确认，避免把「文件没了」误报成「系统打不开」。 */
  exists(path: string): Promise<boolean>
}

export type BrowserOpenOutcome =
  | { ok: true; via: 'browser' }
  /** `browserError` 有值 = 浏览器那条路失败过，是降级；没值 = 中文路径的正常走法。 */
  | { ok: true; via: 'associated-app'; browserError?: string }
  | { ok: false; reason: string; vanished: boolean; url: string }

function reasonOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  const text = String(error ?? '').trim()
  return text || 'unknown error'
}

/** 把 `file://` URL 交给默认浏览器，非 ASCII 路径改用关联程序。 */
export async function openFileInBrowser(
  deps: BrowserOpenDeps,
  target: string,
): Promise<BrowserOpenOutcome> {
  const url = pathToFileURL(target).href

  // 中文路径上 openExternal 必失败（见文件头注释），直接交给关联程序：
  // 不去撞那次注定失败的调用，否则每开一次都多一条误警报日志。
  // 注意判的是**原始路径**：pathToFileURL 已经把中文百分号编码成 %E6…，
  // 编完之后的 URL 本身就是纯 ASCII，拿 URL 判会永远走错分支。
  if (!isAscii(target)) {
    const direct = await deps.openPath(target)
    if (!direct) return { ok: true, via: 'associated-app' }
    const lastChance = await deps
      .openExternal(url)
      .then(() => '')
      .catch((error: unknown) => reasonOf(error))
    if (!lastChance) return { ok: true, via: 'browser' }
    const vanished = !(await deps.exists(target))
    return { ok: false, reason: direct || lastChance, vanished, url }
  }
  let browserError = ''
  try {
    await deps.openExternal(url)
    return { ok: true, via: 'browser' }
  } catch (error) {
    browserError = reasonOf(error)
  }

  // 文件在打开前一瞬被移走（agent 刚重写过、云端占位文件下载不出来）时，
  // 兜底只会把同一个错误再撞一次，这里先分开判。
  if (!(await deps.exists(target))) {
    return { ok: false, reason: browserError, vanished: true, url }
  }

  const pathError = await deps.openPath(target)
  if (!pathError) return { ok: true, via: 'associated-app', browserError }

  return { ok: false, reason: browserError || pathError, vanished: false, url }
}

/** 路径里任何非 ASCII 字符会让 Windows 那侧的打开失败，所以先判字符集。 */
export function isAscii(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return !/[^\x00-\x7F]/.test(value)
}

/**
 * 把系统返回的原始文本翻成一句认得出来的话。
 *
 * 不改写就无法解释的部分：0x2 是「找不到文件」，用户看到英文系统错误只会以为
 * 是这个按钮坏了。其余错误原样带出去，至少能搜到。
 */
export function explainOpenError(reason: string): string {
  if (/0x2\b|ERROR_FILE_NOT_FOUND|找不到指定的文件|cannot find the file/i.test(reason)) {
    return '系统找不到这个文件'
  }
  if (/0x1f\b|SE_ERR_NOASSOC|no association/i.test(reason)) return '这台机器没有打开 .html 的程序'
  return reason
}

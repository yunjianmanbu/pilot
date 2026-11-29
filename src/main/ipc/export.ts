// Markdown 文档导出：PDF / Word。渲染层交来的是渲染好的 HTML，主进程负责
// 落地成文件（`../doc-export.ts`），这里只做参数校验、保存目录与工作区归属。
import type { IpcContext } from '../ipc-context'
import { app } from 'electron'
import { isAbsolute } from 'node:path'
import { exportDocument } from '../doc-export'
import type { DocExportFormat } from '../../shared/doc-export'

/** 单次导出的 HTML 上限。超过这个体量的文档本来就该拆，别让 IPC 通道背它。 */
const MAX_HTML_BYTES = 8 * 1024 * 1024

function asFormat(value: unknown): DocExportFormat {
  return value === 'docx' ? 'docx' : 'pdf'
}

export function registerExportIpc(ctx: IpcContext): void {
  /**
   * 导出当前文档。
   *
   * 渲染层传的 `workspace` 只当提示：只有已登记的工作区才用它当保存目录和
   * 图片解析根，否则退回当前活动工作区——避免这个通道变成「任意路径探测」的
   * 入口。最终落点还要过一遍系统保存对话框，用户自己确认。
   */
  ctx.handle('pilot:doc-export', async (input: unknown) => {
    if (ctx.rendererSurface === 'web') {
      throw new Error('浏览器端不支持导出 PDF / Word，请在桌面端操作')
    }
    if (!input || typeof input !== 'object') throw new Error('缺少导出参数')
    const request = input as Record<string, unknown>

    const html = typeof request['html'] === 'string' ? request['html'] : ''
    if (!html.trim()) throw new Error('没有可导出的内容')
    if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
      throw new Error('文档过大，无法一次导出')
    }

    const requested =
      typeof request['workspace'] === 'string' && isAbsolute(request['workspace'])
        ? request['workspace']
        : ''
    const known = requested
      ? ctx.store.workspaces().some((entry) => entry.path === requested)
      : false
    const workspace = (known ? requested : '') || ctx.store.activeWorkspace() || ''

    return exportDocument({
      title: typeof request['title'] === 'string' ? request['title'] : '',
      html,
      format: asFormat(request['format']),
      baseName: typeof request['baseName'] === 'string' ? request['baseName'] : '',
      defaultDir: workspace || app.getPath('documents'),
      ...(workspace ? { mediaRoot: workspace } : {}),
      ...(typeof request['language'] === 'string' ? { language: request['language'] } : {}),
    })
  })
}

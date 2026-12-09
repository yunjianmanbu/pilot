import { useEffect, useState } from 'react'
import type { DocumentTabInfo, DocumentTabsView, DocumentWindowState, FilePreview } from '../../shared/types'
import { applyLocaleSetting, t } from './i18n'
import { FilePreviewBody } from './components/FilePreviewBody'
import { DocumentTabsBar } from './components/DocumentTabsBar'
import { RefreshIcon } from './icons'

/**
 * A file shown in its own window — several files, in fact.
 *
 * Why this exists: reading a generated report used to mean opening the drawer
 * over the transcript, which on a small window hid the run the user was
 * watching. This window loads the same bundle through `doc.html`, so it can
 * render the exact same preview body while the main window keeps its layout —
 * and because it only ever calls `previewFile` / `documentTabs`, it cannot touch
 * a run at all.
 *
 * 顶部那条标签栏让一个窗口装下多个文件：对比两版报告、同一目录里的几个页面，都
 * 不必在任务栏里堆一排几乎一样的窗口。标签的增删顺序由主进程决定（`document-tabs.ts`
 * 纯函数），这里只画和上报点击；关掉最后一个标签时主进程会关窗口。
 *
 * Closing the window is the window manager's job — the title bar already has a
 * close button, so this page does not draw a second one.
 */
export function DocumentWindow({ workspace, path }: { workspace: string; path: string }) {
  const [tabs, setTabs] = useState<DocumentTabsView>({
    tabs: [{ workspace, path, name: nameOf(path), folder: folderOf(path) }],
    active: 0,
  })
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [preview, setPreview] = useState<FilePreview | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [notice, setNotice] = useState('')
  // 缩放与导出由 FilePreviewBody 自己持有状态，这里只给一个挂载点：
  // 标题栏已经有文件名和「刷新」，再让工具条单独占一行就白帽一层高度。
  const [toolsSlot, setToolsSlot] = useState<HTMLDivElement | null>(null)

  // Paint with the same palette as the app: the settings live in the store the
  // main window writes, and this window must not read the disk itself.
  useEffect(() => {
    let cancelled = false
    void window.pilot
      .documentState()
      .then((state: DocumentWindowState) => {
        if (cancelled) return
        const root = document.documentElement
        root.dataset['theme'] = state.theme
        root.dataset['fontSize'] = state.fontSize
        root.dataset['platform'] = state.platform
        applyLocaleSetting(state.locale)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  // 主进程是标签的唯一权威：打开新文件、切换、关闭都会推一份新列表过来。
  // 窗口标题也跟着当前标签走，这样任务栏上显示的就是用户正看的那份文件。
  useEffect(() => {
    let cancelled = false
    void window.pilot
      .documentTabs()
      .then((view) => {
        if (!cancelled && view && view.tabs.length > 0) setTabs(view)
      })
      .catch(() => undefined)
    const off = window.pilot.onDocumentTabs((view) => {
      if (view.tabs.length > 0) setTabs(view)
    })
    return () => {
      cancelled = true
      off()
    }
  }, [])

  const activeTab: DocumentTabInfo | undefined = tabs.tabs[tabs.active]
  const activePath = activeTab?.path ?? path
  const activeWorkspace = activeTab?.workspace ?? workspace

  useEffect(() => {
    document.title = `Pilot · ${nameOf(activePath)}`
  }, [activePath])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setNotice('')
    window.pilot
      .previewFile(activeWorkspace, activePath)
      .then((next) => {
        if (cancelled) return
        setPreview(next)
        setError('')
      })
      .catch((reason: unknown) => {
        if (cancelled) return
        setPreview(null)
        setError(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeWorkspace, activePath, reloadKey])

  const switchTo = (index: number): void => {
    if (index === tabs.active) return
    void window.pilot
      .activateDocumentTab(index)
      .then((view) => {
        if (view && view.tabs.length > 0) setTabs(view)
      })
      .catch(() => undefined)
  }

  const closeAt = (index: number): void => {
    // 关掉最后一个标签时主进程会关窗口，这里不用再改本地状态。
    void window.pilot.closeDocumentTab(index).catch(() => undefined)
  }

  return (
    <div className="doc-window">
      {tabs.tabs.length > 0 ? (
        <DocumentTabsBar
          tabs={tabs.tabs}
          active={tabs.active}
          onActivate={switchTo}
          onClose={closeAt}
        />
      ) : null}
      <header className="doc-window-head">
        <span className="doc-window-name" title={activePath}>
          {nameOf(activePath)}
        </span>
        <div className="doc-window-tools" ref={setToolsSlot} />
        <button
          type="button"
          className="icon-text-button"
          title={t('重新读取文件')}
          onClick={() => setReloadKey((value) => value + 1)}
        >
          <RefreshIcon width={12} height={12} />
          {t('刷新')}
        </button>
        {/* 关闭交给窗口自己的标题栏：这里再画一个 x 就是同一个动作的两颗按钮。 */}
      </header>
      <main className="doc-window-body">
        {error ? <div className="doc-window-error">{error}</div> : null}
        {notice ? <div className="preview-export-error">{notice}</div> : null}
        {!error && preview ? (
          <FilePreviewBody
            key={`${activeWorkspace}|${preview.path}`}
            preview={preview}
            workspacePath={activeWorkspace}
            toolsTarget={toolsSlot}
            onNotice={setNotice}
            onOpenExternal={() => {
              void window.pilot.openFile(activeWorkspace, activePath).catch(() => undefined)
            }}
          />
        ) : null}
        {!error && !preview && loading ? (
          <div className="preview-loading">
            <i className="spinner" />
            {t('打开文件…')}
          </div>
        ) : null}
      </main>
    </div>
  )
}

function nameOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

function folderOf(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part.length > 0)
  return parts.length > 1 ? parts.slice(0, -1).join('/') : ''
}

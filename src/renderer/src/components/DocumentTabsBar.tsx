import type { DocumentTabInfo } from '../../../shared/types'
import { t } from '../i18n'

/**
 * 独立预览窗口顶部的标签栏。
 *
 * 拆成只看 props 的纯组件，是为了让它能被静态渲染后断言：标签的增删顺序属于
 * 主进程（`document-tabs.ts`），而「名字、所在目录、当前项、关闭按钮」到底是
 * 怎么画出来的，只有在这里才看得见。
 */
export function DocumentTabsBar({
  tabs,
  active,
  onActivate,
  onClose,
}: {
  tabs: DocumentTabInfo[]
  /** 当前标签下标。 */
  active: number
  onActivate: (index: number) => void
  onClose: (index: number) => void
}) {
  if (tabs.length === 0) return null
  return (
    <nav className="doc-tabs" role="tablist" aria-label={t('已打开的文件')}>
      {tabs.map((tab, index) => (
        <div
          key={`${tab.workspace}|${tab.path}`}
          className={index === active ? 'doc-tab doc-tab-active' : 'doc-tab'}
        >
          <button
            type="button"
            role="tab"
            aria-selected={index === active}
            className="doc-tab-label"
            title={tab.folder ? `${tab.folder}/${tab.name}` : tab.name}
            onClick={() => onActivate(index)}
          >
            <span className="doc-tab-name">{tab.name}</span>
            {tab.folder ? <span className="doc-tab-folder">{tab.folder}</span> : null}
          </button>
          <button
            type="button"
            className="doc-tab-close"
            title={t('关闭这个文件')}
            aria-label={t('关闭这个文件')}
            onClick={() => onClose(index)}
          >
            ×
          </button>
        </div>
      ))}
    </nav>
  )
}

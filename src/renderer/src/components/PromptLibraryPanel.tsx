import { useCallback, useEffect, useMemo, useState } from 'react'
import type { PromptCatalogItem, PromptForm, PromptView } from '../../../shared/prompts'
import { PROMPT_NODES, PROMPT_REVISIONS_PER_ENTRY } from '../../../shared/prompts'
import { copyText } from '../clipboard'
import { t } from '../i18n'
import { excerptAround, Highlighted } from '../search-highlight'

/**
 * 设置 →「提示词」。
 *
 * 回答三个问题，顺序就是页面的顺序：
 * 1. 现在到底有哪些提示词、各自属于哪个节点、什么时候会发出去（目录）；
 * 2. 某一条此刻的文本长什么样（全文，或为什么取不到定稿全文）；
 * 3. 它最近被改成了什么样（变更历史，按版本对齐）。
 *
 * 只读：这里的文本来自代码里的常量，要改就去改源码位置那一行。做成「可编辑」
 * 反而危险——编辑出来的文本不会进代码，下次启动就消失。
 */

/** ISO → 本地时间；跨天也要能分清，所以带上日期。 */
function stampedAt(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', {
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function formLabel(form: PromptForm): string {
  if (form === 'static') return t('固定文本')
  if (form === 'template') return t('按输入拼装')
  return t('运行时注入')
}

/** 改动大小的读法：只有新增不给删除，避免“+12 −0”看起来像没删东西。 */
function deltaLabel(added: number, removed: number): string {
  return t('新增 {v1} 行，删除 {v2} 行', { v1: String(added), v2: String(removed) })
}

export function PromptLibraryPanel({ refreshKey }: { refreshKey?: number }) {
  const [items, setItems] = useState<PromptView[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState('')
  /** 正在对照的历史版本（用 `at` 定位）；空串表示看当前文本。 */
  const [revisionAt, setRevisionAt] = useState('')
  const [copied, setCopied] = useState('')

  const load = useCallback(() => {
    setBusy(true)
    return window.pilot
      .promptsCatalog()
      .then((next) => {
        setItems(next)
        setError('')
        setSelectedId((current) =>
          current && next.some((item) => item.id === current) ? current : (next[0]?.id ?? ''),
        )
      })
      .catch((caught: unknown) => {
        setError(caught instanceof Error ? caught.message : String(caught))
      })
      .finally(() => setBusy(false))
  }, [])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  const groups = useMemo(() => groupByNode(items, query), [items, query])
  const selected = items.find((item) => item.id === selectedId) ?? null
  const revision = selected?.revisions.find((item) => item.at === revisionAt) ?? null
  const staticCount = items.filter((item) => item.text !== null).length

  const copy = (key: string, text: string) => {
    void copyText(text).then((ok) => {
      if (!ok) return
      setCopied(key)
      window.setTimeout(() => setCopied((current) => (current === key ? '' : current)), 1500)
    })
  }

  return (
    <div className="prompt-library">
      <div className="prompt-library-head">
        <div className="settings-subhead">
          <strong>{t('提示词')}</strong>
          <span>
            {t('所有节点与功能发给模型的提示词都在这里：当前文本、触发条件、源码位置和变更历史。')}
          </span>
        </div>
        <div className="prompt-library-tools">
          <input
            className="text-input prompt-library-search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('搜索标题、触发条件或文本')}
            aria-label={t('搜索提示词')}
          />
          <button type="button" className="button ghost small" onClick={() => void load()} disabled={busy}>
            {busy ? <i className="spinner" /> : null}
            {t('重新读取')}
          </button>
        </div>
      </div>

      {error ? <div className="settings-error">{t('读取失败：{v1}', { v1: error })}</div> : null}

      <div className="prompt-library-body">
        <nav className="prompt-library-list" aria-label={t('提示词列表')}>
          {groups.map((group) => (
            <div className="prompt-library-group" key={group.node}>
              <span className="prompt-library-node">
                {group.node}
                <em>{group.items.length}</em>
              </span>
              {group.items.map((item) => {
                const hint = promptHitHint(item, query)
                return (
                <button
                  key={item.id}
                  type="button"
                  className={`prompt-library-item${item.id === selectedId ? ' is-active' : ''}`}
                  onClick={() => {
                    setSelectedId(item.id)
                    setRevisionAt('')
                  }}
                >
                  <span>
                    <Highlighted text={item.title} query={query} />
                  </span>
                  {hint ? (
                    <span className="prompt-library-hit">
                      {hint.field} ·{' '}
                      <Highlighted text={excerptAround(hint.text, query, 64)} query={query} />
                    </span>
                  ) : null}
                  <em>{formLabel(item.form)}</em>
                </button>
                )
              })}
            </div>
          ))}
          {groups.length === 0 ? <p className="settings-hint">{t('没有匹配的提示词。')}</p> : null}
        </nav>

        <div className="prompt-library-detail">
          {selected ? (
            <>
              <div className="prompt-library-title">
                <h4>
                  <Highlighted text={selected.title} query={query} />
                </h4>
                <span className={`prompt-library-tag form-${selected.form}`}>{formLabel(selected.form)}</span>
                <span className="prompt-library-tag">{selected.node}</span>
              </div>

              <dl className="prompt-library-facts">
                <dt>{t('触发条件')}</dt>
                <dd>
                  <Highlighted text={selected.trigger} query={query} />
                </dd>
                <dt>{t('源码位置')}</dt>
                <dd>
                  <code>
                    <Highlighted text={selected.source} query={query} />
                  </code>
                  <button
                    type="button"
                    className="button ghost small"
                    onClick={() => copy(`source-${selected.id}`, selected.source)}
                  >
                    {copied === `source-${selected.id}` ? t('已复制') : t('复制')}
                  </button>
                </dd>
                {selected.inputs && selected.inputs.length > 0 ? (
                  <>
                    <dt>{t('注入的上下文')}</dt>
                    <dd>
                      <ul className="prompt-library-inputs">
                        {selected.inputs.map((input) => (
                          <li key={input}>
                            <Highlighted text={input} query={query} />
                          </li>
                        ))}
                      </ul>
                    </dd>
                  </>
                ) : null}
                {selected.note ? (
                  <>
                    <dt>{t('为什么没有固定全文')}</dt>
                    <dd>{selected.note}</dd>
                  </>
                ) : null}
              </dl>

              <div className="prompt-library-texthead">
                <strong>{revision ? t('历史版本 {v1}', { v1: stampedAt(revision.at) }) : t('当前文本')}</strong>
                {selected.text !== null ? (
                  <button
                    type="button"
                    className="button ghost small"
                    onClick={() => copy(`text-${selected.id}-${revision?.at ?? 'now'}`, revision?.text ?? selected.text ?? '')}
                  >
                    {copied === `text-${selected.id}-${revision?.at ?? 'now'}` ? t('已复制') : t('复制全文')}
                  </button>
                ) : null}
                {revision ? (
                  <button type="button" className="button ghost small" onClick={() => setRevisionAt('')}>
                    {t('回到当前文本')}
                  </button>
                ) : null}
              </div>

              {revision ? (
                <pre className="prompt-library-text">
                  <Highlighted text={revision.text} query={query} />
                </pre>
              ) : selected.text !== null ? (
                <>
                  <pre className="prompt-library-text">
                    <Highlighted text={selected.text} query={query} />
                  </pre>
                  <p className="settings-note">
                    {t('这段文本直接取自源码常量：想改它，改源码位置那一处，改完再刷新这里。')}
                  </p>
                </>
              ) : (
                <p className="settings-hint">
                  {t('这条提示词在运行期按上下文拼装，没有一份可复制的定稿全文；上面列的是它会带上哪些上下文。')}
                </p>
              )}

              <div className="settings-subhead">
                <strong>{t('变更历史')}</strong>
                <span>{t('保留最近 {v1} 版，按打开这一页时记录的文本比对。', { v1: String(PROMPT_REVISIONS_PER_ENTRY) })}</span>
              </div>
              {selected.revisions.length > 0 ? (
                <>
                  <div className="prompt-library-revisions">
                    {selected.revisions.map((item, index) => (
                      <button
                        key={item.at + item.hash}
                        type="button"
                        className={`prompt-library-revision${item.at === revisionAt ? ' is-active' : ''}`}
                        onClick={() => setRevisionAt(item.at === revisionAt ? '' : item.at)}
                      >
                        <span>{stampedAt(item.at)}</span>
                        <em>{deltaLabel(item.added, item.removed)}</em>
                        <code>{item.hash.slice(0, 8)}</code>
                        {index === 0 ? <b>{t('当前')}</b> : null}
                      </button>
                    ))}
                  </div>
                  {selected.firstSeen ? (
                    <p className="settings-note">
                      {t('本条目最早记录于 {v1}。', { v1: stampedAt(selected.firstSeen) })}
                    </p>
                  ) : null}
                </>
              ) : (
                <p className="settings-hint">
                  {t('还没有历史版本：下一次打开这一页时会把当前文本记成第一版。')}
                </p>
              )}
            </>
          ) : (
            <p className="settings-hint">{t('左侧选一条提示词查看。')}</p>
          )}
        </div>
      </div>

      <p className="settings-note">
        {t('共 {v1} 条，其中 {v2} 条能在这里看到定稿全文。', {
          v1: String(items.length),
          v2: String(staticCount),
        })}
      </p>
    </div>
  )
}

/**
 * 列表行只画标题，但搜索范围是标题 + 触发条件 + 源码位置 + 注入上下文 + 全文。
 *
 * 标题没命中时这一行会一个字也不高亮，看着像搜错了；这里给出「命中的是哪个字段
 * 里的哪一段」，按页面里字段的顺序取第一个命中的。
 */
function promptHitHint(
  item: PromptCatalogItem,
  query: string,
): { field: string; text: string } | null {
  const needle = query.trim().toLowerCase()
  if (!needle) return null
  if (item.title.toLowerCase().includes(needle)) return null
  if (item.trigger.toLowerCase().includes(needle)) {
    return { field: t('触发条件'), text: item.trigger }
  }
  if (item.source.toLowerCase().includes(needle)) {
    return { field: t('源码位置'), text: item.source }
  }
  const input = item.inputs?.find((value) => value.toLowerCase().includes(needle))
  if (input) return { field: t('注入的上下文'), text: input }
  if (item.text && item.text.toLowerCase().includes(needle)) {
    return { field: t('正文'), text: item.text }
  }
  return null
}

/** 按节点分组：顺序照 `PROMPT_NODES`，catalog 里出现的其它节点排在后面。 */
function groupByNode(
  items: PromptCatalogItem[],
  query: string,
): Array<{ node: string; items: PromptCatalogItem[] }> {
  const needle = query.trim().toLowerCase()
  const matches = items.filter((item) => {
    if (!needle) return true
    return [item.title, item.trigger, item.source, item.text ?? '', ...(item.inputs ?? [])]
      .join('\n')
      .toLowerCase()
      .includes(needle)
  })
  const order = [...PROMPT_NODES] as string[]
  for (const item of matches) if (!order.includes(item.node)) order.push(item.node)
  return order
    .map((node) => ({ node, items: matches.filter((item) => item.node === node) }))
    .filter((group) => group.items.length > 0)
}

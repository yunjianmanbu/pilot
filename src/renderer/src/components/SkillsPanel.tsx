import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  SkillDetail,
  SkillExportResult,
  SkillImportResult,
  SkillInstallResult,
  SkillListItem,
  SkillMarketItem,
  SkillMarketSource,
  SkillMarketView,
  WorkspaceSummary,
} from '../../../shared/types'
import { LayersIcon, RefreshIcon, SearchIcon, XIcon } from '../icons'
import { t } from '../i18n'
import { useEscapeClose } from './useEscapeClose'

/** 技能的正文做成提示词塞进输入框，模型按既有的 use_skill 路径去读全文。 */
export function skillPrompt(name: string): string {
  return t(
    '请使用工作区技能「{v1}」。先调用 use_skill 读完它，再用简短的话说明它要求什么、你会按哪几步做，然后问我要处理的具体内容。先不要动文件，等我确认。',
    { v1: name },
  )
}

/** 新建技能的提示词：让模型把流程写成 SKILL.md，而不是让用户自己记格式。 */
export function createSkillPrompt(): string {
  return t(
    '把我刚才让你做过的那套流程整理成一个工作区技能：用 create_skill 写到 .pilot/skills/<简短英文名>/SKILL.md，description 一句话说清它做什么，when_to_use 写清什么情况下该用，正文写成分步可执行的步骤，并把怎么验证成功一起写进去。如果一时想不起具体流程，先问我要整理哪一件。',
  )
}

/**
 * 一张技能卡片。抽成独立组件是为了让测试能直接静态渲染一行——面板本身要先取
 * 清单才出内容，而「技能叫什么、什么时候该用、点了会发生什么」正是用户唯一能
 * 看见的证据。
 */
export function SkillCard({
  skill,
  loading,
  onToggle,
  onUse,
  onEdit,
  selectable,
  selected,
  onSelect,
}: {
  skill: SkillListItem
  loading?: boolean
  onToggle?: () => void
  onUse?: () => void
  /** 面板里「编辑」：把这条技能的正文读出来后填进表单。 */
  onEdit?: () => void
  /** 勾选导出：没有这个回调就不画勾选框（单独静态渲染时保持原样）。 */
  selectable?: boolean
  selected?: boolean
  onSelect?: () => void
}) {
  return (
    <article className={`tools-card skills-card${selected ? ' is-selected' : ''}`}>
      <div className="tools-card-head">
        <div className="skills-card-title">
          {selectable ? (
            <input
              type="checkbox"
              className="skills-select"
              checked={selected === true}
              onChange={onSelect}
              aria-label={t('勾选「{v1}」用于导出', { v1: skill.name })}
              title={t('勾选后「导出」只带这一条')}
            />
          ) : null}
          <div>
            <h3>{skill.name}</h3>
            <div className="tools-meta">
              <span
                className={
                  skill.scope === 'global'
                    ? 'tools-chip source-global'
                    : 'tools-chip source-workspace'
                }
              >
                {skill.scope === 'global' ? t('全局技能') : t('工作区技能')}
              </span>
              <span className="tools-chip">{t('{v1} 字符', { v1: skill.bodyChars })}</span>
              {skill.resources.length > 0 ? (
                <span className="tools-chip">
                  {t('{v1} 个附属文件', { v1: skill.resources.length })}
                </span>
              ) : null}
            </div>
          </div>
        </div>
        <div className="tools-actions">
          <button
            type="button"
            className="button"
            onClick={onToggle}
            disabled={loading}
            title={t('看这份技能的完整说明')}
          >
            {loading ? t('读取中…') : t('看全文')}
          </button>
          {onEdit ? (
            <button
              type="button"
              className="button ghost"
              onClick={onEdit}
              disabled={loading}
              title={t('直接在面板里改描述、触发条件与正文')}
            >
              {t('编辑')}
            </button>
          ) : null}
          <button type="button" className="button primary" onClick={onUse} title={t('把这条技能带进输入框')}>
            {t('用这条')}
          </button>
        </div>
      </div>
      <p className="tools-description">{skill.description}</p>
      {skill.whenToUse ? (
        <p className="skills-when">
          <strong>{t('什么时候用')}</strong>
          {skill.whenToUse}
        </p>
      ) : null}
      <div className="tools-facts">
        <span>{skill.path}</span>
      </div>
    </article>
  )
}

/**
 * 「看全文」弹框：技能正文是长文档，放在卡片里展开会把整列卡片顶下去，
 * 滚走之后很难再回到原位置；弹框盖在列表上方，关闭即回到原卡片。
 */
export function SkillBodyDialog({
  skill,
  detail,
  loading,
  onClose,
  onEdit,
  onUse,
}: {
  skill: SkillListItem
  detail?: SkillDetail | null
  loading?: boolean
  onClose: () => void
  onEdit?: () => void
  onUse?: () => void
}) {
  useEscapeClose(onClose)
  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal skill-body-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('技能全文：{v1}', { v1: skill.name })}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <h2>
              <LayersIcon width={18} height={18} />
              {skill.name}
            </h2>
            <p>{skill.description}</p>
          </div>
          <button type="button" className="modal-close" onClick={onClose} aria-label={t('关闭')}>
            <XIcon width={17} height={17} />
          </button>
        </div>
        <div className="modal-body skill-body-dialog">
          <div className="tools-meta">
            <span
              className={
                skill.scope === 'global' ? 'tools-chip source-global' : 'tools-chip source-workspace'
              }
            >
              {skill.scope === 'global' ? t('全局技能') : t('工作区技能')}
            </span>
            <span className="tools-chip">{t('{v1} 字符', { v1: skill.bodyChars })}</span>
            {skill.resources.length > 0 ? (
              <span className="tools-chip">
                {t('{v1} 个附属文件', { v1: skill.resources.length })}
              </span>
            ) : null}
          </div>
          {skill.whenToUse ? (
            <p className="skills-when">
              <strong>{t('什么时候用')}</strong>
              {skill.whenToUse}
            </p>
          ) : null}
          {loading ? (
            <div className="unified-empty all-todos-empty">
              <i className="spinner" />
              {t('正在读取全文…')}
            </div>
          ) : detail ? (
            <pre className="skills-body">{detail.body}</pre>
          ) : (
            <p className="tools-description">
              {t('读不到这条技能的正文，请检查文件是否还在，然后点「刷新」重试。')}
            </p>
          )}
        </div>
        <div className="modal-footer">
          <span className="tools-facts">
            <span>{skill.path}</span>
          </span>
          <div className="modal-actions">
            {onEdit ? (
              <button type="button" className="button ghost" onClick={onEdit}>
                {t('编辑')}
              </button>
            ) : null}
            {onUse ? (
              <button
                type="button"
                className="button primary"
                onClick={onUse}
                title={t('把这条技能带进输入框')}
              >
                {t('用这条')}
              </button>
            ) : null}
            <button type="button" className="button" onClick={onClose}>
              {t('关闭')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** 面板里新建 / 编辑一条技能时表单里的值；保存前进主进程做校验与落盘。 */
export interface SkillFormValues {
  mode: 'create' | 'edit'
  name: string
  description: string
  whenToUse: string
  body: string
  scope: 'workspace' | 'global'
}

/**
 * 手写技能的表单。
 *
 * 以前「新建技能」只能把提示词丢给对话，等模型写完再看结果；这条路径保留（表单
 * 右下角的入口），但改一行错字不该再开一整轮对话，所以正文、描述、触发条件都能
 * 直接在这里改。名字在编辑时是只读的：改名等于换一个目录，那应该走「新建」。
 */
export function SkillEditor({
  initial,
  busy,
  onCancel,
  onAskAi,
  onSave,
}: {
  initial: SkillFormValues
  busy?: boolean
  onCancel: () => void
  /** 不想自己写的时候回头找模型：关掉表单并把新建技能的提示词丢进对话。 */
  onAskAi?: () => void
  onSave: (values: SkillFormValues) => void
}) {
  const [values, setValues] = useState<SkillFormValues>(initial)
  const set = <K extends keyof SkillFormValues>(key: K, value: SkillFormValues[K]): void =>
    setValues((previous) => ({ ...previous, [key]: value }))
  const editing = values.mode === 'edit'
  const ready =
    values.name.trim() !== '' &&
    values.description.trim() !== '' &&
    values.body.trim() !== ''
  return (
    <section className="tools-card skills-editor">
      <div className="tools-card-head">
        <div>
          <h3>{editing ? t('编辑技能「{v1}」', { v1: values.name }) : t('手写一条技能')}</h3>
          <div className="tools-meta">
            <span className="tools-chip">{editing ? t('保存后立即生效') : t('直接写成 SKILL.md，不经对话')}</span>
          </div>
        </div>
      </div>
      <div className="skills-editor-fields">
        <label className="settings-field">
          <span className="field-label">{t('名字（目录名）')}</span>
          <input
            className="text-input"
            value={values.name}
            readOnly={editing}
            placeholder="weekly-report"
            onChange={(event) => set('name', event.target.value)}
          />
          <em className="field-hint">
            {editing
              ? t('编辑时不能改名；换个名字等于另一条技能，请新建。')
              : t('字母、数字、中文、- 和 _，它会成为 .pilot/skills/<名字>/ 目录。')}
          </em>
        </label>
        <label className="settings-field">
          <span className="field-label">{t('范围')}</span>
          <select
            className="text-input"
            value={values.scope}
            disabled={editing}
            onChange={(event) => set('scope', event.target.value as 'workspace' | 'global')}
          >
            <option value="workspace">{t('这个工作区')}</option>
            <option value="global">{t('全局（所有工作区可用）')}</option>
          </select>
        </label>
        <label className="settings-field wide">
          <span className="field-label">{t('一句话描述')}</span>
          <input
            className="text-input"
            value={values.description}
            placeholder={t('例如：把本周提交整理成周报')}
            onChange={(event) => set('description', event.target.value)}
          />
        </label>
        <label className="settings-field wide">
          <span className="field-label">{t('什么时候用（可选）')}</span>
          <input
            className="text-input"
            value={values.whenToUse}
            placeholder={t('例如：用户提到周报、本周进展、汇报')}
            onChange={(event) => set('whenToUse', event.target.value)}
          />
        </label>
        <label className="settings-field wide">
          <span className="field-label">{t('正文（Markdown 步骤）')}</span>
          <textarea
            className="text-input skills-editor-body"
            rows={12}
            value={values.body}
            placeholder={t('1. 先找出本周的提交…\n2. 按项目分组…\n3. 验证：周报里每个项目都有提交链接')}
            onChange={(event) => set('body', event.target.value)}
          />
          <em className="field-hint">
            {t('{v1} 字符。写清步骤和「怎么算成功」，别写成一整篇散文。', {
              v1: values.body.length,
            })}
          </em>
        </label>
      </div>
      <div className="tools-actions">
        {editing ? null : (
          <button type="button" className="button ghost" onClick={onAskAi} disabled={!onAskAi}>
            {t('改为交给对话写')}
          </button>
        )}
        <button type="button" className="button ghost" onClick={onCancel}>
          {t('取消')}
        </button>
        <button
          type="button"
          className="button primary"
          disabled={busy || !ready}
          onClick={() => onSave(values)}
        >
          {busy ? t('保存中…') : editing ? t('保存修改') : t('创建技能')}
        </button>
      </div>
    </section>
  )
}

/** 一条技能的安装状态，决定按钮该说「安装」「更新」还是「覆盖安装」。 */
export function marketAction(
  item: Pick<SkillMarketItem, 'installed' | 'installedVersion' | 'updatable' | 'error'>,
): 'blocked' | 'overwrite' | 'update' | 'installed' | 'install' {
  if (item.error) return 'blocked'
  if (item.installed && !item.installedVersion) return 'overwrite'
  if (!item.installed) return 'install'
  return item.updatable ? 'update' : 'installed'
}

/**
 * 技能库里的一张卡。和「全部技能」的卡长得一致，但按钮做的是「从可信来源
 * 拉到本地」，所以必须同时说清三件事：来自哪个源、版本号、装没装。
 */
export function SkillMarketCard({
  item,
  busy,
  onInstall,
}: {
  item: SkillMarketItem
  busy?: boolean
  onInstall?: () => void
}) {
  const action = marketAction(item)
  const buttonLabel =
    action === 'update'
      ? t('更新到 {v1}', { v1: item.version })
      : action === 'overwrite'
        ? t('覆盖安装')
        : action === 'installed'
          ? t('已安装')
          : t('安装到工作区')
  return (
    <article className="tools-card skills-card">
      <div className="tools-card-head">
        <div>
          <h3>{item.title || item.name}</h3>
          <div className="tools-meta">
            <span className={item.sourceId === 'builtin' ? 'tools-chip source-workspace' : 'tools-chip source-global'}>
              {item.sourceLabel}
            </span>
            <span className="tools-chip">{t('v{v1}', { v1: item.version })}</span>
            {action === 'installed' ? (
              <span className="tools-chip ok">{t('已安装 {v1}', { v1: item.installedVersion ?? '' })}</span>
            ) : null}
            {action === 'update' ? (
              <span className="tools-chip warn">
                {t('已装 {v1}，可更新', { v1: item.installedVersion ?? '' })}
              </span>
            ) : null}
            {action === 'overwrite' ? (
              <span className="tools-chip warn">{t('工作区已有同名技能')}</span>
            ) : null}
            {item.tags.map((tag) => (
              <span key={tag} className="tools-chip">
                {tag}
              </span>
            ))}
          </div>
        </div>
        <div className="tools-actions">
          <button
            type="button"
            className="button primary"
            onClick={onInstall}
            disabled={busy || action === 'blocked' || action === 'installed'}
            title={
              action === 'overwrite'
                ? t('会覆盖工作区里你自己写的同名技能，点之前会再确认一次')
                : t('从可信来源拉取并校验 SHA-256 后写入 .pilot/skills')
            }
          >
            {busy ? t('安装中…') : buttonLabel}
          </button>
        </div>
      </div>
      <p className="tools-description">{item.description}</p>
      {item.whenToUse ? (
        <p className="skills-when">
          <strong>{t('什么时候用')}</strong>
          {item.whenToUse}
        </p>
      ) : null}
      {item.error ? <p className="skills-market-error">{item.error}</p> : null}
      <div className="tools-facts">
        <span>.pilot/skills/{item.name}/SKILL.md</span>
        <span>{t('sha256 {v1}…', { v1: item.sha256.slice(0, 12) })}</span>
      </div>
    </article>
  )
}

/** 来源条：可信与否、能装多少条、为什么连不上，都直接显示。 */
export function SkillMarketSources({ sources }: { sources: SkillMarketSource[] }) {
  return (
    <div className="skills-market-sources">
      {sources.map((source) => (
        <div key={source.id} className="skills-market-source">
          <strong>{source.label}</strong>
          <span className={source.trusted ? 'tools-chip ok' : 'tools-chip warn'}>
            {source.trusted ? t('可信来源') : t('不在可信名单')}
          </span>
          <span className="tools-chip">{t('{v1} 条', { v1: source.skillCount })}</span>
          <code>{source.url}</code>
          {source.error ? <em>{source.error}</em> : null}
        </div>
      ))}
    </div>
  )
}

/**
 * 左下角「技能」：把 `.pilot/skills/<名称>/SKILL.md` 变成用户看得见的列表。
 *
 * 技能本来就存在，而且是模型侧的工具（`use_skill` 读全文、`create_skill` 写入），
 * 缺的是人的入口：以前只有模型在系统提示里看到这份清单，用户既不知道工作区里
 * 有哪些技能，也没有办法指定「这次用这条」。这个面板补的就是这两件事——
 * 看一眼全文，或者点「用这条」把技能名带进输入框。
 */
export function SkillsPanel({
  workspace,
  onUse,
  onCreate,
  onError,
  onNotice,
}: {
  workspace: WorkspaceSummary | null
  onUse: (skill: SkillListItem) => void
  onCreate: () => void
  onError: (message: string) => void
  onNotice?: (message: string) => void
}) {
  const [skills, setSkills] = useState<SkillListItem[] | null>(null)
  const [details, setDetails] = useState<Record<string, SkillDetail | null>>({})
  const [openName, setOpenName] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [tab, setTab] = useState<'installed' | 'market'>('installed')
  const [market, setMarket] = useState<SkillMarketView | null>(null)
  const [marketLoading, setMarketLoading] = useState(false)
  const [marketError, setMarketError] = useState<string | null>(null)
  const [busyName, setBusyName] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [exporting, setExporting] = useState(false)
  /** 勾选导出：空表示不挑，导出全部。 */
  const [selected, setSelected] = useState<string[]>([])
  /** 列表搜索：只过滤展示，不影响勾选、导出与调用。 */
  const [query, setQuery] = useState('')
  /** 非 null 时列表上方出现新建 / 编辑表单。 */
  const [form, setForm] = useState<SkillFormValues | null>(null)
  const [saving, setSaving] = useState(false)

  const load = useCallback(() => {
    if (!workspace) {
      setSkills([])
      return
    }
    setLoading(true)
    setDetails({})
    setOpenName(null)
    setSelected([])
    window.pilot
      .skillsList(workspace.path)
      .then((list) => setSkills(list))
      .catch((reason: unknown) => {
        onError(reason instanceof Error ? reason.message : String(reason))
        setSkills([])
      })
      .finally(() => setLoading(false))
  }, [workspace, onError])

  useEffect(() => {
    load()
  }, [load])

  const loadMarket = useCallback(() => {
    if (!workspace) {
      setMarket(null)
      return
    }
    setMarketLoading(true)
    setMarketError(null)
    window.pilot
      .skillsMarket(workspace.path)
      .then((view) => setMarket(view))
      .catch((reason: unknown) => {
        setMarketError(reason instanceof Error ? reason.message : String(reason))
        setMarket(null)
      })
      .finally(() => setMarketLoading(false))
  }, [workspace])

  // 已装状态是跟工作区走的：换了工作区就丢掉上一份技能库结果。
  useEffect(() => {
    setMarket(null)
    setMarketError(null)
    setBusyName(null)
  }, [workspace?.path])

  const openMarket = useCallback(() => {
    setTab('market')
    loadMarket()
  }, [loadMarket])

  const installFromMarket = useCallback(
    (item: SkillMarketItem) => {
      if (!workspace) return
      // 同名但不是技能库装的，是用户自己写的：先问一遍才覆盖。
      const needsOverwrite = item.installed && !item.installedVersion
      const ask = typeof window !== 'undefined' ? window.confirm : undefined
      if (
        needsOverwrite &&
        !(
          ask &&
          ask(
            t(
              '用户级技能目录里已经有同名技能「{v1}」，它不是技能库安装的。覆盖会替换 ~/.pilot/skills/{v1}/SKILL.md，确认继续？',
              { v1: item.name },
            ),
          )
        )
      ) {
        return
      }
      setBusyName(item.name)
      window.pilot
        .installSkill(workspace.path, item.name, needsOverwrite)
        .then((result: SkillInstallResult) => {
          onNotice?.(
            result.updated
              ? t('技能「{v1}」已更新到 v{v2}', { v1: result.name, v2: result.version })
              : t('技能「{v1}」已安装（所有工作区可用，v{v2}）', { v1: result.name, v2: result.version }),
          )
          // 装完两边都要重读：已装列表多了这条，技能库里的按钮变成「已安装」。
          loadMarket()
          load()
        })
        .catch((reason: unknown) =>
          onError(reason instanceof Error ? reason.message : String(reason)),
        )
        .finally(() => setBusyName(null))
    },
    [workspace, onNotice, onError, loadMarket, load],
  )

  const toggle = useCallback(
    (skill: SkillListItem) => {
      if (!workspace) return
      if (openName === skill.name) {
        setOpenName(null)
        return
      }
      setOpenName(skill.name)
      if (details[skill.name]) return
      window.pilot
        .readSkill(workspace.path, skill.name)
        .then((detail) => setDetails((previous) => ({ ...previous, [skill.name]: detail })))
        .catch((reason: unknown) => {
          // 把这一条标成「读不到」，否则弹框会一直停在读取中。
          setDetails((previous) => ({ ...previous, [skill.name]: null }))
          onError(reason instanceof Error ? reason.message : String(reason))
        })
    },
    [workspace, openName, details, onError],
  )

  /**
   * 导入：外部技能的兼容改写全在主进程做，这里只负责「问一句要不要覆盖」和把
   * 结果说清楚。用户不需要知道手里那份文件是不是标准 SKILL.md。
   *
   * `paths` 只有冲突重试时才传：上次的源路径由主进程回传，用户不用再选一遍文件。
   */
  const runImport = useCallback(
    async (
      overwrite: boolean,
      paths?: string[],
      scope?: 'workspace' | 'global',
    ) => {
      if (!workspace) return
      setImporting(true)
      try {
        const result: SkillImportResult | null = await window.pilot.importSkills(workspace.path, {
          overwrite,
          ...(paths ? { paths } : {}),
          // 默认装到当前工作区；「导入到全局」与插件、应用一致，装一次所有工作区可用。
          ...(scope ? { scope } : {}),
        })
        if (!result) return
        if (result.conflicts.length > 0) {
          const ask = typeof window !== 'undefined' ? window.confirm : undefined
          if (
            ask &&
            ask(
              t('已经有同名技能：{v1}。覆盖它们的 SKILL.md 吗？（目录里的其它文件保持不动）', {
                v1: result.conflicts.join('、'),
              }),
            )
          ) {
            await runImport(true, result.sources, scope)
            return
          }
          onNotice?.(t('已跳过 {v1} 条同名技能，没有覆盖', { v1: result.conflicts.length }))
          return
        }
        const adjusted = result.imported.filter((item) => item.notes.length > 0).length
        const bits: string[] = []
        if (result.imported.length > 0) {
          bits.push(t('导入 {v1} 条技能', { v1: result.imported.length }))
          if (result.scope === 'global') bits.push(t('装到了全局技能目录，所有工作区可用'))
        }
        if (adjusted > 0) bits.push(t('其中 {v1} 条做了兼容处理', { v1: adjusted }))
        if (result.skipped.length > 0) bits.push(t('跳过 {v1} 条', { v1: result.skipped.length }))
        if (bits.length > 0) onNotice?.(bits.join('，'))
        if (result.skipped.length > 0) {
          onError(result.skipped.map((item) => `${item.source}：${item.reason}`).join('\n'))
        }
        load()
      } catch (reason: unknown) {
        onError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        setImporting(false)
      }
    },
    [workspace, onNotice, onError, load],
  )

  const runExport = useCallback(
    async (names?: string[]) => {
      if (!workspace) return
      setExporting(true)
      try {
        const result: SkillExportResult | null = await window.pilot.exportSkills(
          workspace.path,
          names,
        )
      if (!result) return
      const size =
        result.bytes < 1024 * 1024
          ? `${(result.bytes / 1024).toFixed(1)} KB`
          : `${(result.bytes / (1024 * 1024)).toFixed(1)} MB`
      onNotice?.(
        t('已导出 {v1} 条技能到 {v2}（{v3}）', {
          v1: result.count,
          v2: result.path,
          v3: size,
        }),
      )
      if (result.skipped.length > 0) {
        onNotice?.(
          t('有 {v1} 个文件没有导出（超过 5 MB 或读不了）', { v1: result.skipped.length }),
        )
      }
    } catch (reason: unknown) {
      onError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setExporting(false)
    }
    },
    [workspace, onNotice, onError],
  )

  const toggleSelect = useCallback((name: string) => {
    setSelected((previous) =>
      previous.includes(name) ? previous.filter((item) => item !== name) : [...previous, name],
    )
  }, [])

  /** 新建：表单直接写盘，不再绕一轮对话；要模型代写时点「新建技能」。 */
  const openCreateForm = useCallback((scope: 'workspace' | 'global' = 'workspace') => {
    setForm({ mode: 'create', name: '', description: '', whenToUse: '', body: '', scope })
  }, [])

  /**
   * 编辑：正文不在列表摘要里，得先 readSkill 一遍再填。已读过全文的那条直接用缓存。
   */
  const openEditForm = useCallback(
    (skill: SkillListItem) => {
      if (!workspace) return
      const fill = (body: string): void => {
        setForm({
          mode: 'edit',
          name: skill.name,
          description: skill.description,
          whenToUse: skill.whenToUse ?? '',
          body,
          scope: skill.scope === 'global' ? 'global' : 'workspace',
        })
      }
      const cached = details[skill.name]
      if (cached) {
        fill(cached.body)
        return
      }
      window.pilot
        .readSkill(workspace.path, skill.name)
        .then((detail) => {
          if (!detail) throw new Error(t('读不到技能「{v1}」的正文', { v1: skill.name }))
          setDetails((previous) => ({ ...previous, [skill.name]: detail }))
          fill(detail.body)
        })
        .catch((reason: unknown) =>
          onError(reason instanceof Error ? reason.message : String(reason)),
        )
    },
    [workspace, details, onError],
  )

  const submitForm = useCallback(
    async (values: SkillFormValues) => {
      if (!workspace) return
      setSaving(true)
      try {
        const saved = await window.pilot.saveSkill(workspace.path, {
          name: values.name.trim(),
          description: values.description.trim(),
          ...(values.whenToUse.trim() ? { whenToUse: values.whenToUse.trim() } : {}),
          body: values.body,
          scope: values.scope,
          mode: values.mode,
        })
        setForm(null)
        setDetails({})
        load()
        onNotice?.(
          values.mode === 'edit'
            ? t('技能「{v1}」已保存', { v1: saved.name })
            : t('技能「{v1}」已创建（{v2}）', {
                v1: saved.name,
                v2: values.scope === 'global' ? t('全局') : t('工作区'),
              }),
        )
      } catch (reason: unknown) {
        onError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        setSaving(false)
      }
    },
    [workspace, load, onNotice, onError],
  )

  const needle = query.trim().toLowerCase()
  const visibleSkills = useMemo(
    () =>
      (skills ?? []).filter(
        (skill) =>
          !needle ||
          `${skill.name} ${skill.description} ${skill.whenToUse ?? ''}`.toLowerCase().includes(needle),
      ),
    [skills, needle],
  )

  const counts = useMemo(() => {
    const list = skills ?? []
    return {
      total: list.length,
      withResources: list.filter((skill) => skill.resources.length > 0).length,
      chars: list.reduce((sum, skill) => sum + skill.bodyChars, 0),
    }
  }, [skills])

  // 点「看全文」的那一条：只开弹框，不在卡片下方展开正文。
  const openSkill = openName ? ((skills ?? []).find((item) => item.name === openName) ?? null) : null

  if (!workspace) {
    return (
      <div className="page panel-page tools-page unified-page">
        <div className="page-head">
          <div>
            <div className="page-eyebrow">
              <LayersIcon width={13} height={13} />
              {t('技能')}
            </div>
            <h1>{t('技能')}</h1>
            <p>{t('技能放在工作区的 .pilot/skills 里，因此先选一个工作区才能看到它们。')}</p>
          </div>
        </div>
        <div className="unified-empty empty-panel">
          <LayersIcon width={30} height={30} />
          <strong>{t('还没有选择工作区')}</strong>
          <span>{t('选择一个工作区后，这里会列出它的全部技能。')}</span>
        </div>
      </div>
    )
  }

  return (
    <div className="page panel-page tools-page unified-page">
      <div className="page-head">
        <div>
          <div className="page-eyebrow">
            <LayersIcon width={13} height={13} />
            {t('技能')}
          </div>
          <h1>{t('技能')}</h1>
          <p>
            {t('技能是可复用的多步流程：全局的在 ~/.pilot/skills（所有工作区共用一份），这个项目自己的在 {v1} 的 .pilot/skills。Pilot 会自己按需加载；你也可以点「用这条」指定这次用哪一条。', {
              v1: workspace.name,
            })}
          </p>
        </div>
        <div className="stat-strip">
          <div className="stat">
            <strong>{counts.total}</strong>
            <span>{t('条技能')}</span>
          </div>
          <div className="stat">
            <strong>{counts.withResources}</strong>
            <span>{t('条带附属文件')}</span>
          </div>
          <div className="stat">
            <strong>{counts.chars}</strong>
            <span>{t('字符正文')}</span>
          </div>
        </div>
      </div>

      <div className="unified-toolbar">
        {tab === 'installed' ? (
          <div className="unified-search">
            <SearchIcon width={14} height={14} />
            <input
              type="search"
              value={query}
              placeholder={t('按名称、说明或使用场景搜索技能')}
              aria-label={t('搜索技能')}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query ? (
              <button
                type="button"
                className="knowledge-clear"
                aria-label={t('清空搜索')}
                onClick={() => setQuery('')}
              >
                <XIcon width={12} height={12} />
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="page-tabs" role="tablist" aria-label={t('技能操作')}>
        <button
          type="button"
          className={tab === 'installed' ? 'page-tab is-active' : 'page-tab'}
          role="tab"
          aria-selected={tab === 'installed'}
          onClick={() => setTab('installed')}
        >
          {t('全部技能')}
        </button>
        <button
          type="button"
          className={tab === 'market' ? 'page-tab is-active' : 'page-tab'}
          role="tab"
          aria-selected={tab === 'market'}
          onClick={openMarket}
          title={t('官方内置技能包与在线技能库，可拉取到工作区')}
        >
          {t('技能库')}
        </button>
        <button type="button" className="page-tab" onClick={onCreate} title={t('让 Pilot 把这套流程写成技能')}>
          {t('新建技能')}
        </button>
        <button
          type="button"
          className="page-tab"
          onClick={() => openCreateForm()}
          title={t('直接在这里写名字、描述与正文，保存即生效，不用开对话')}
        >
          {t('手写一条')}
        </button>
        <button
          type="button"
          className="page-tab"
          disabled={importing}
          onClick={() => void runImport(false)}
          title={t(
            '导入外部技能：支持 .md / .mdc / .txt / .zip 或整个技能目录，不是标准格式也能用（会自动补齐名字与描述）',
          )}
        >
          {importing ? t('导入中…') : t('导入技能')}
        </button>
        <button
          type="button"
          className="page-tab"
          disabled={importing}
          onClick={() => void runImport(false, undefined, 'global')}
          title={t(
            '导入到全局技能目录：装一次，所有工作区都能用；插件与应用也是全局装一次即可',
          )}
        >
          {importing ? t('导入中…') : t('导入到全局')}
        </button>
        <button
          type="button"
          className="page-tab"
          disabled={exporting || (skills ?? []).length === 0}
          onClick={() => void runExport(selected.length > 0 ? selected : undefined)}
          title={
            selected.length > 0
              ? t('只导出勾选的 {v1} 条技能', { v1: selected.length })
              : t(
                  '把全部技能导成一个 zip（每条一个目录、带上附属文件），可直接带到另一台机器或另一个 agent；勾选卡片则只导出勾选的',
                )
          }
        >
          {exporting
            ? t('导出中…')
            : selected.length > 0
              ? t('导出所选 {v1} 条', { v1: selected.length })
              : t('导出技能')}
        </button>
        <button
          type="button"
          className="page-tab"
          onClick={() => {
            void window.pilot
              .openGlobalSkillsDir()
              .catch((error: unknown) => onError(String(error)))
          }}
          title={t('打开全局技能目录：放进去的技能每个工作区都能用')}
        >
          {t('全局技能目录')}
        </button>
        <button
          type="button"
          className="page-tabs-refresh"
          title={t('重新读取技能清单')}
          aria-label={t('刷新')}
          onClick={() => {
            load()
            if (tab === 'market') loadMarket()
          }}
          disabled={loading || marketLoading}
        >
          {loading || marketLoading ? (
            <i className="spinner tiny" />
          ) : (
            <RefreshIcon width={14} height={14} />
          )}
        </button>
        </div>
      </div>

      {form ? (
        <SkillEditor
          key={`${form.mode}:${form.name}`}
          initial={form}
          busy={saving}
          onCancel={() => setForm(null)}
          onAskAi={onCreate}
          onSave={(values) => void submitForm(values)}
        />
      ) : null}

      {tab === 'installed' ? (
        skills === null ? (
          <div className="unified-empty all-todos-empty">
            <i className="spinner" />
            {t('正在读取技能清单…')}
          </div>
        ) : skills.length === 0 ? (
          <div className="unified-empty all-todos-empty">
            <LayersIcon width={26} height={26} />
            <strong>{t('这个工作区还没有技能')}</strong>
            <span>
              {t('技能由 Pilot 写下来：把做过一遍的流程让它整理成技能，下次就能复用。')}
            </span>
            <button type="button" className="button primary" onClick={onCreate}>
              {t('让 Pilot 把这套流程写成技能')}
            </button>
            <button type="button" className="button" onClick={openMarket}>
              {t('到技能库里装一条')}
            </button>
          </div>
        ) : visibleSkills.length === 0 ? (
          <div className="unified-empty all-todos-empty">
            <SearchIcon width={26} height={26} />
            <strong>{t('没有匹配的技能')}</strong>
            <span>{t('换个关键词，或清空搜索查看全部技能。')}</span>
            <button type="button" className="button" onClick={() => setQuery('')}>
              {t('清空搜索')}
            </button>
          </div>
        ) : (
          <div className="tools-list tools-grid">
            {visibleSkills.map((skill) => (
              <SkillCard
                key={skill.name}
                skill={skill}
                loading={openName === skill.name && details[skill.name] === undefined}
                onToggle={() => toggle(skill)}
                onUse={() => onUse(skill)}
                onEdit={() => openEditForm(skill)}
                selectable
                selected={selected.includes(skill.name)}
                onSelect={() => toggleSelect(skill.name)}
              />
            ))}
          </div>
        )
      ) : marketLoading && !market ? (
        <div className="unified-empty all-todos-empty">
          <i className="spinner" />
          {t('正在读取技能库…')}
        </div>
      ) : marketError ? (
        <div className="unified-empty all-todos-empty">
          <LayersIcon width={26} height={26} />
          <strong>{t('技能库读取失败')}</strong>
          <span>{marketError}</span>
          <button type="button" className="button" onClick={loadMarket}>
            {t('重试')}
          </button>
        </div>
      ) : market ? (
        <>
          <SkillMarketSources sources={market.sources} />
          {market.skills.length === 0 ? (
            <div className="unified-empty all-todos-empty">
              <LayersIcon width={26} height={26} />
              <strong>{t('技能库里暂时没有可安装的技能')}</strong>
              <span>
                {t('内置包缺失或在线库连不上时这里会是空的，原因写在上面每个来源后面。')}
              </span>
            </div>
          ) : (
            <div className="tools-list tools-grid">
              {market.skills.map((item) => (
                <SkillMarketCard
                  key={item.name}
                  item={item}
                  busy={busyName === item.name}
                  onInstall={() => installFromMarket(item)}
                />
              ))}
            </div>
          )}
        </>
      ) : null}

      {openSkill ? (
        <SkillBodyDialog
          skill={openSkill}
          detail={details[openSkill.name]}
          loading={details[openSkill.name] === undefined}
          onClose={() => setOpenName(null)}
          onEdit={() => {
            setOpenName(null)
            openEditForm(openSkill)
          }}
          onUse={() => {
            setOpenName(null)
            onUse(openSkill)
          }}
        />
      ) : null}

      <div className="tools-note">
        {t('技能是文档，不是可执行代码：它不会越过审批、沙箱与凭据规则。改 .pilot/skills 里的文件后点刷新即可看到。')}
      </div>
      <div className="tools-note">
        {t(
          '导入会在写盘前把外部技能翻译成 Pilot 认识的标准格式：名字不合规会改成目录名、缺描述会用正文第一段补上、别的工具才用的字段会忽略，改了什么都会在提示里说明。导出的 zip 是「每条一个目录 + SKILL.md」，别的 agent 也能直接用。',
        )}
      </div>
      {tab === 'market' ? (
        <div className="tools-note">
          {t('技能库只从可信来源安装：内置包随安装包分发，在线库只接受 https 且域名在可信名单里的索引；每条正文写入前都要通过 SHA-256 校验，校验不过就一个字节都不写。')}
        </div>
      ) : null}
    </div>
  )
}

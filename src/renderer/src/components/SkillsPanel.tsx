import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  SkillDetail,
  SkillInstallResult,
  SkillListItem,
  SkillMarketItem,
  SkillMarketSource,
  SkillMarketView,
  WorkspaceSummary,
} from '../../../shared/types'
import { LayersIcon, RefreshIcon } from '../icons'
import { t } from '../i18n'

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
  detail,
  loading,
  onToggle,
  onUse,
}: {
  skill: SkillListItem
  detail?: SkillDetail | null
  loading?: boolean
  onToggle?: () => void
  onUse?: () => void
}) {
  return (
    <article className="tools-card skills-card">
      <div className="tools-card-head">
        <div>
          <h3>{skill.name}</h3>
          <div className="tools-meta">
            <span className="tools-chip source-workspace">{t('工作区技能')}</span>
            <span className="tools-chip">{t('{v1} 字符', { v1: skill.bodyChars })}</span>
            {skill.resources.length > 0 ? (
              <span className="tools-chip">
                {t('{v1} 个附属文件', { v1: skill.resources.length })}
              </span>
            ) : null}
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
      {detail ? <pre className="skills-body">{detail.body}</pre> : null}
      <div className="tools-facts">
        <span>{skill.path}</span>
      </div>
    </article>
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

  const load = useCallback(() => {
    if (!workspace) {
      setSkills([])
      return
    }
    setLoading(true)
    setDetails({})
    setOpenName(null)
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
              '工作区里已经有同名技能「{v1}」，它不是技能库安装的。覆盖会替换 .pilot/skills/{v1}/SKILL.md，确认继续？',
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
              : t('技能「{v1}」已安装到工作区（v{v2}）', { v1: result.name, v2: result.version }),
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
        .catch((reason: unknown) =>
          onError(reason instanceof Error ? reason.message : String(reason)),
        )
    },
    [workspace, openName, details, onError],
  )

  const counts = useMemo(() => {
    const list = skills ?? []
    return {
      total: list.length,
      withResources: list.filter((skill) => skill.resources.length > 0).length,
      chars: list.reduce((sum, skill) => sum + skill.bodyChars, 0),
    }
  }, [skills])

  if (!workspace) {
    return (
      <div className="page panel-page tools-page">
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
        <div className="empty-panel">
          <LayersIcon width={30} height={30} />
          <strong>{t('还没有选择工作区')}</strong>
          <span>{t('选择一个工作区后，这里会列出它的全部技能。')}</span>
        </div>
      </div>
    )
  }

  return (
    <div className="page panel-page tools-page">
      <div className="page-head">
        <div>
          <div className="page-eyebrow">
            <LayersIcon width={13} height={13} />
            {t('技能')}
          </div>
          <h1>{t('技能')}</h1>
          <p>
            {t('技能是可复用的多步流程，存在于 {v1} 的 .pilot/skills 里。Pilot 会自己按需加载；你也可以点「用这条」指定这次用哪一条。', {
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

      {tab === 'installed' ? (
        skills === null ? (
          <div className="all-todos-empty">
            <i className="spinner" />
            {t('正在读取技能清单…')}
          </div>
        ) : skills.length === 0 ? (
          <div className="all-todos-empty">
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
        ) : (
          <div className="tools-list tools-grid">
            {skills.map((skill) => (
              <SkillCard
                key={skill.name}
                skill={skill}
                detail={openName === skill.name ? details[skill.name] : null}
                loading={openName === skill.name && details[skill.name] === undefined}
                onToggle={() => toggle(skill)}
                onUse={() => onUse(skill)}
              />
            ))}
          </div>
        )
      ) : marketLoading && !market ? (
        <div className="all-todos-empty">
          <i className="spinner" />
          {t('正在读取技能库…')}
        </div>
      ) : marketError ? (
        <div className="all-todos-empty">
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
            <div className="all-todos-empty">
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

      <div className="tools-note">
        {t('技能是文档，不是可执行代码：它不会越过审批、沙箱与凭据规则。改 .pilot/skills 里的文件后点刷新即可看到。')}
      </div>
      {tab === 'market' ? (
        <div className="tools-note">
          {t('技能库只从可信来源安装：内置包随安装包分发，在线库只接受 https 且域名在可信名单里的索引；每条正文写入前都要通过 SHA-256 校验，校验不过就一个字节都不写。')}
        </div>
      ) : null}
    </div>
  )
}

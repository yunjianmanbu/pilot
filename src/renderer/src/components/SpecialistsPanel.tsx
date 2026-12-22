import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  RemoteHostView,
  SessionSummary,
  Specialist,
  SpecialistAutonomy,
  SpecialistCapability,
  SpecialistDesk,
  SpecialistKind,
  SpecialistRemoteScope,
  SpecialistScope,
  SpecialistStage,
  SpecialistsSnapshot,
  WorkspaceSummary,
} from '../../../shared/types'
import { t } from '../i18n'
import { LayersIcon, PlusIcon, PencilIcon, SearchIcon, TrashIcon, UsersIcon, XIcon } from '../icons'
import { SpecialistWorkbench } from './SpecialistWorkbench'
import { capabilityLabel, kindLabel } from './specialist-labels'

/**
 * 专员管理面板：一张卡片一个专员，右边是它的详情/编辑表单。
 *
 * 这里只管「职责记录」这一层：负责什么、可写哪个仓库、工作台在哪条会话上。
 * 真正干活的执行者是专员那条常驻会话，所以每张卡都留一个「进入工作台」——
 * 点进去就是普通的会话界面，用户在里面下达、跟踪任务，不需要另学一套操作。
 *
 * 数据全部来自 `window.pilot.specialists()` 的一份快照：新建/保存/删除/绑定之后
 * 主进程会返回新的整份快照，渲染层不做增量拼接（绑定同一条会话时，主进程会先
 * 给原专员解绑，增量拼容易漏掉这一步）。
 */
interface FormState {
  /** 空 = 新建；有值 = 编辑这条记录。 */
  id?: string
  name: string
  kind: SpecialistKind
  primaryRoot: string
  /** 每行一个绝对路径。 */
  memberRoots: string
  /** 逗号或换行分隔的业务词，派任务时按它匹配。 */
  keywords: string
  /** 打开的能力门。空数组 = 这一路都不许用；新建时默认全开。 */
  capabilities: SpecialistCapability[]
  autonomy: SpecialistAutonomy
  /**
   * 工作区范围：all = 全部（以后新增的也自动在内）/ selected = 清单 / roots = 旧档「只主仓库」。
   * `selected` 时具体勾了哪些在 `workspacePaths`；另外两档不存清单。
   */
  scope: SpecialistScope
  /** scope=selected 时勾选的工作区绝对路径。 */
  workspacePaths: string[]
  /** 远程 Pilot 范围：all = 全部（以后配对的也自动在内）/ selected = 清单。 */
  remoteScope: SpecialistRemoteScope
  /** remoteScope=selected 时勾选的远程主机 id。 */
  remoteHostIds: string[]
  /** 每行一条目标，写成「文本 | 检查命令」，命令可留空。 */
  goals: string
}

/**
 * 资源开关在面板上的顺序。新增一项要在 `shared/types.ts` 的 SpecialistCapability
 * 里加一项，并在这里排进去——`capabilityLabel` 的 switch 会提示漏了哪一项。
 * 顺序按「动手 → 调度 → 记忆」排，用户扫一眼就知道哪几项是外发风险。
 */
const CAPABILITY_ORDER: SpecialistCapability[] = [
  'tools',
  'skills',
  'mcp',
  'workspace',
  'remote',
  'batch',
  'schedule',
  'spawn',
  'delegate',
  'memory',
  'self-improve',
]

const EMPTY_FORM: FormState = {
  name: '',
  // 新建默认「全能员工」：没有归属、所有资源都开放，和用户的期望一致。
  kind: 'general',
  primaryRoot: '',
  memberRoots: '',
  keywords: '',
  capabilities: [...CAPABILITY_ORDER],
  autonomy: 'partner',
  // 范围默认「全部」：新建就能干活，不用先去勾资源。
  scope: 'all',
  workspacePaths: [],
  remoteScope: 'all',
  remoteHostIds: [],
  goals: '',
}

function toForm(specialist: Specialist): FormState {
  return {
    id: specialist.id,
    name: specialist.name,
    kind: specialist.kind,
    primaryRoot: specialist.primaryRoot,
    memberRoots: specialist.memberRoots.join('\n'),
    keywords: (specialist.keywords ?? []).join('、'),
    capabilities: [...specialist.capabilities],
    autonomy: specialist.autonomy,
    scope: specialist.scope,
    workspacePaths: [...(specialist.workspacePaths ?? [])],
    remoteScope: specialist.remoteScope ?? 'all',
    remoteHostIds: [...(specialist.remoteHostIds ?? [])],
    goals: specialist.goals.map((goal) => (goal.check ? `${goal.text} | ${goal.check}` : goal.text)).join('\n'),
  }
}

function splitLines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function splitKeywords(value: string): string[] {
  return value
    .split(/[,，、\s]+/)
    .map((word) => word.trim())
    .filter(Boolean)
}

function parseGoals(value: string): { text: string; check: string }[] {
  return splitLines(value).map((line) => {
    const at = line.indexOf('|')
    if (at < 0) return { text: line, check: '' }
    return { text: line.slice(0, at).trim(), check: line.slice(at + 1).trim() }
  })
}

function toggleCapability(
  current: SpecialistCapability[],
  capability: SpecialistCapability,
): SpecialistCapability[] {
  return current.includes(capability)
    ? current.filter((entry) => entry !== capability)
    : [...current, capability]
}

/** 范围清单的勾选：路径与远程主机 id 共用这一份逻辑。 */
function toggleValue(current: string[], value: string): string[] {
  return current.includes(value)
    ? current.filter((entry) => entry !== value)
    : [...current, value]
}

/** 卡片/详情上的一行范围摘要：`all` 说全部，`selected` 报数量，`roots`/其他报旧档。 */
function workspaceScopeLabel(scope: SpecialistScope, picked: number): string {
  if (scope === 'all') return t('全部工作区')
  if (scope === 'selected') return t('{v1} 个工作区', { v1: picked })
  return t('主仓库 + 成员仓库')
}

function remoteScopeLabel(scope: SpecialistRemoteScope, picked: number): string {
  return scope === 'selected' ? t('{v1} 台远程', { v1: picked }) : t('全部远程')
}

function autonomyLabel(autonomy: SpecialistAutonomy): string {
  return autonomy === 'partner' ? t('受托伙伴') : t('逐步确认')
}

function stageLabel(stage: SpecialistStage): string {
  return stage === 'learn'
    ? t('了解')
    : stage === 'build'
      ? t('建设')
      : stage === 'release'
        ? t('发布')
        : stage === 'grow'
          ? t('增长')
          : t('空闲')
}

export function SpecialistsPanel({
  workspaces,
  sessions,
  remoteHosts,
  activeSessionId,
  activeSessionTitle,
  onOpenDesk,
  onOpenSession,
  onOpenRemoteSession,
  onError,
  onNotice,
}: {
  workspaces: WorkspaceSummary[]
  /** 当前工作区的会话，用于「把专员挂到哪条会话上」。 */
  sessions: SessionSummary[]
  /**
   * 可勾选的远程主机（`window.pilot.remoteHosts()` 的同一份数据，由 App 周期刷新）。
   *
   * 退化方案：这个 prop 缺失或为空时（旧宿主、服务器模式没接远程通道），清单只列
   * 记录里已保存的 id，并在下面明写「当前拿不到远程列表」——不会因此把已勾的全清掉。
   */
  remoteHosts?: RemoteHostView[]
  activeSessionId?: string
  activeSessionTitle?: string
  /** 进入工作台：由 App 负责切工作区、切会话，与打开一条普通会话同一条路。 */
  onOpenDesk: (desk: SpecialistDesk) => void
  /** 工作台里点开一条本地任务：它在哪个工作区的哪条会话上。 */
  onOpenSession?: (workspacePath: string, sessionId: string) => void
  /** 工作台里点开一条远程任务：对端的会话。 */
  onOpenRemoteSession?: (hostId: string, sessionId: string) => void
  onError?: (message: string) => void
  onNotice?: (message: string) => void
}) {
  const [snapshot, setSnapshot] = useState<SpecialistsSnapshot | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  /** 正在看的「资源调度台」专员 id：非空时右栏整块让给工作台。 */
  const [workbenchId, setWorkbenchId] = useState<string | null>(null)
  const [form, setForm] = useState<FormState | null>(null)
  const [bindTarget, setBindTarget] = useState('')
  const [busy, setBusy] = useState(false)
  /** 左栏专员列表的搜索关键词：只过滤展示，不改记录与选中逻辑。 */
  const [query, setQuery] = useState('')

  const fail = useCallback(
    (error: unknown) => {
      onError?.(error instanceof Error ? error.message : String(error))
    },
    [onError],
  )

  const load = useCallback(async () => {
    try {
      const next = await window.pilot.specialists()
      setSnapshot(next)
      setSelectedId((current) => {
        if (current && next.specialists.some((entry) => entry.id === current)) return current
        return next.specialists[0]?.id ?? null
      })
    } catch (error) {
      fail(error)
      setSnapshot({ specialists: [], desks: [] })
    }
  }, [fail])

  useEffect(() => {
    void load()
  }, [load])

  const selected = useMemo(
    () => snapshot?.specialists.find((entry) => entry.id === selectedId) ?? null,
    [snapshot, selectedId],
  )

  // 换了选中的专员，绑定下拉跟着换成它当前的会话，避免把上一个专员的选择带过来。
  useEffect(() => {
    setBindTarget(selected?.sessionId ?? '')
  }, [selected?.id, selected?.sessionId])

  const deskFor = useCallback(
    (specialistId: string) => snapshot?.desks.find((entry) => entry.specialistId === specialistId) ?? null,
    [snapshot],
  )

  const sessionTitle = useCallback(
    (sessionId: string): string => {
      if (!sessionId) return ''
      if (activeSessionId === sessionId && activeSessionTitle) return activeSessionTitle
      return sessions.find((entry) => entry.id === sessionId)?.title || sessionId.slice(0, 8)
    },
    [activeSessionId, activeSessionTitle, sessions],
  )

  const workspaceName = (path: string): string =>
    workspaces.find((entry) => entry.path === path)?.name || path

  const run = useCallback(
    async (action: () => Promise<void>) => {
      setBusy(true)
      try {
        await action()
      } catch (error) {
        fail(error)
      } finally {
        setBusy(false)
      }
    },
    [fail],
  )

  const save = useCallback(async () => {
    if (!form) return
    // 只校验名称：主仓库留空是正常状态（无归属的全能员工），不再拦人。
    if (!form.name.trim()) {
      onError?.(t('专员的名称必填（主仓库可留空，留空即无归属的全能员工）'))
      return
    }
    await run(async () => {
      const next = await window.pilot.saveSpecialist({
        ...(form.id ? { id: form.id } : {}),
        name: form.name.trim(),
        kind: form.kind,
        primaryRoot: form.primaryRoot.trim(),
        memberRoots: splitLines(form.memberRoots),
        keywords: splitKeywords(form.keywords),
        capabilities: form.capabilities,
        autonomy: form.autonomy,
        scope: form.scope,
        // 只有 selected 才写清单；另外两档一律清空，否则以后再改成 selected 时会
        // 把一份早先勾过的旧清单当成“这次的选择”带出来。
        workspacePaths: form.scope === 'selected' ? form.workspacePaths : [],
        remoteScope: form.remoteScope,
        remoteHostIds: form.remoteScope === 'selected' ? form.remoteHostIds : [],
        goals: parseGoals(form.goals),
      })
      setSnapshot(next)
      setForm(null)
      const saved = next.specialists.find((entry) => entry.name === form.name.trim())
      if (saved) setSelectedId(saved.id)
      // 新建时主进程已经把它自己的工作台建好并绑上（不用再点「建工作台」）；
      // 只有应用里一个工作区都没有的极端情况才会没有会话，那时候说清楚下一步。
      if (form.id) onNotice?.(t('专员已更新'))
      else if (saved && next.desks.some((entry) => entry.specialistId === saved.id)) {
        onNotice?.(t('专员已创建，工作台已就绪，点「进入工作台」就能开始对话'))
      } else {
        onNotice?.(t('专员已创建；拿不到文档目录，先在应用里打开一个工作区，再点「进入工作台」'))
      }
    })
  }, [form, onError, onNotice, run])

  const remove = useCallback(
    async (specialist: Specialist) => {
      if (!window.confirm(t('删除专员「{v1}」？它的工作台会话会保留，只是不再挂在它名下。', { v1: specialist.name }))) {
        return
      }
      await run(async () => {
        const next = await window.pilot.removeSpecialist(specialist.id)
        setSnapshot(next)
        setSelectedId(next.specialists[0]?.id ?? null)
        setForm(null)
        onNotice?.(t('已删除'))
      })
    },
    [onNotice, run],
  )

  const openDesk = useCallback(
    async (specialist: Specialist) => {
      await run(async () => {
        const desk = await window.pilot.openSpecialistDesk(specialist.id)
        // 建工作台会顺带把会话写入记录，重读一次让卡片上的状态跟上。
        setSnapshot(await window.pilot.specialists())
        onOpenDesk(desk)
      })
    },
    [onOpenDesk, run],
  )

  const bind = useCallback(
    async (specialist: Specialist, sessionId: string) => {
      await run(async () => {
        const next = await window.pilot.bindSpecialist(specialist.id, sessionId)
        setSnapshot(next)
        onNotice?.(sessionId ? t('已绑定会话') : t('已解绑会话'))
      })
    },
    [onNotice, run],
  )

  const sessionOptions = useMemo(() => {    const options: { id: string; label: string }[] = []
    const seen = new Set<string>()
    for (const entry of sessions) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      options.push({
        id: entry.id,
        label: `${entry.title || t('未命名会话')} · ${workspaceName(entry.workspacePath)}`,
      })
    }
    // 专员可能挂在别的项目里：那条会话不在当前列表，也要能被解绑/看到。
    if (selected?.sessionId && !seen.has(selected.sessionId)) {
      options.push({ id: selected.sessionId, label: sessionTitle(selected.sessionId) })
    }
    return options
  }, [selected?.sessionId, sessionTitle, sessions, workspaces])

  /**
   * 可勾选的工作区（`scope === 'selected'` 时显示）。
   *
   * 用应用已知的全部工作区，不只当前会话所在的那个：专员的职责常常跨几个项目。
   * 过滤掉 `parentPath` 有值的任务目录：那是「每个任务一个文件夹」自动派生出来的，
   * 几十上百条，用户勾的应该是主工作区（勾了主工作区就包含其子目录），不然清单
   * 会淹掉真正的项目。
   */
  const workspaceChoices = useMemo(
    () =>
      workspaces
        .filter((entry) => Boolean(entry.path) && !entry.parentPath)
        .map((entry) => ({ path: entry.path, name: entry.name || entry.path })),
    [workspaces],
  )

  /**
   * 可勾选的远程主机（`remoteScope === 'selected'` 时显示）。
   *
   * 退化方案：宿主没把 `remoteHosts` 传进来（旧宿主 / 服务器模式没接远程通道）时
   * 按空列表处理——已保存但不在清单里的 id 仍会单独列出来（下面那段兜底），
   * 用户看得见、也取消得掉，不会因为拿不到列表就把勾的全静默清空。
   */
  const remoteChoices = useMemo(
    () =>
      (remoteHosts ?? []).map((entry) => ({
        id: entry.id,
        name: entry.deviceName || entry.id,
        kind: entry.kind,
      })),
    [remoteHosts],
  )

  const editing = form !== null

  const visibleSpecialists = useMemo(() => {
    const list = snapshot?.specialists ?? []
    const needle = query.trim().toLowerCase()
    if (!needle) return list
    return list.filter((entry) =>
      `${entry.name} ${entry.primaryRoot ?? ''} ${kindLabel(entry.kind)} ${autonomyLabel(entry.autonomy)}`
        .toLowerCase()
        .includes(needle),
    )
  }, [snapshot, query])

  /** 工作台看的是记录里这一条：专员被删或改名时跟着变，不复制一份会过期的对象。 */
  const workbenchSpecialist = workbenchId
    ? (snapshot?.specialists.find((entry) => entry.id === workbenchId) ?? null)
    : null

  return (
    <div className="page specialists-page unified-page">
      <div className="page-head specialists-head">
        <div>
          <div className="page-eyebrow">
            <UsersIcon width={13} height={13} />
            {t('专员')}
          </div>
          <h1>{t('专员团队')}</h1>
          <p>
            {snapshot === null
              ? t('加载中…')
              : snapshot.specialists.length === 0
                ? t('还没有专员。建一个，它会有一份职责记录和一个独立的工作台。')
                : t('{v1} 个专员 · 每个专员有一条自己的工作台会话，在里面下达任务即可', {
                    v1: snapshot.specialists.length,
                  })}
          </p>
        </div>
        <div className="specialists-head-actions unified-head-actions">
          <button
            type="button"
            className="button primary"
            disabled={busy}
            onClick={() => {
              setForm({ ...EMPTY_FORM })
              setSelectedId(null)
            }}
          >
            <PlusIcon width={14} height={14} />
            {t('新建专员')}
          </button>
        </div>
      </div>

      <div className="specialists-body">
        <aside className="specialists-list" aria-label={t('专员列表')}>
          <div className="unified-search specialists-list-search">
            <SearchIcon width={14} height={14} />
            <input
              type="search"
              value={query}
              placeholder={t('按名称或职责搜索专员')}
              aria-label={t('搜索专员')}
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
          {snapshot === null ? (
            <p className="specialists-hint">{t('加载中…')}</p>
          ) : snapshot.specialists.length === 0 ? (
            <div className="unified-empty compact specialists-empty">
              <UsersIcon width={18} height={18} />
              <strong>{t('还没有专员')}</strong>
              <span>{t('点右上角「新建专员」，填个名称就行，它会自建一个专属工作区。')}</span>
            </div>
          ) : visibleSpecialists.length === 0 ? (
            <div className="unified-empty compact specialists-empty">
              <UsersIcon width={18} height={18} />
              <strong>{t('没有匹配的专员')}</strong>
              <span>{t('换个关键词，或清空搜索查看全部专员。')}</span>
              <button type="button" className="button" onClick={() => setQuery('')}>
                {t('清空搜索')}
              </button>
            </div>
          ) : (
            visibleSpecialists.map((specialist) => {
              const desk = deskFor(specialist.id)
              const isActive = specialist.id === selectedId && !editing
              return (
                <div
                  key={specialist.id}
                  role="button"
                  tabIndex={0}
                  className={`specialists-card${isActive ? ' is-active' : ''}`}
                  onClick={() => {
                    setSelectedId(specialist.id)
                    setForm(null)
                    setWorkbenchId(null)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      setSelectedId(specialist.id)
                      setForm(null)
                      setWorkbenchId(null)
                    }
                  }}
                >
                  <div className="specialists-card-top">
                    <span
                      className="specialists-card-name"
                      title={specialist.primaryRoot || t('未锚定 · 全能员工')}
                    >
                      {specialist.name}
                    </span>
                    <span className="specialists-tag">{kindLabel(specialist.kind)}</span>
                    <span
                      className={`specialists-tag${specialist.autonomy === 'partner' ? ' is-partner' : ''}`}
                    >
                      {autonomyLabel(specialist.autonomy)}
                    </span>
                  </div>
                  <div
                    className="specialists-card-root"
                    title={specialist.primaryRoot || t('未锚定 · 全能员工')}
                  >
                    {specialist.primaryRoot || t('未锚定 · 全能员工')}
                  </div>
                  <div className="specialists-card-meta">
                    <LayersIcon width={12} height={12} />
                    {workspaceScopeLabel(
                      specialist.scope,
                      specialist.workspacePaths?.length ?? 0,
                    )}
                    {' · '}
                    {remoteScopeLabel(
                      specialist.remoteScope,
                      specialist.remoteHostIds?.length ?? 0,
                    )}
                  </div>
                  <div className="specialists-card-meta">
                    <LayersIcon width={12} height={12} />
                    {desk
                      ? t('工作台 · {v1}', { v1: sessionTitle(desk.sessionId) })
                      : t('还没有工作台')}
                  </div>
                </div>
              )
            })
          )}
        </aside>

        <section className="specialists-detail">
          {editing ? (
            <div className="specialists-form">
              <h2>{form.id ? t('编辑专员') : t('新建专员')}</h2>
              <label className="specialists-field">
                <span>{t('名称')}</span>
                <input
                  className="text-input"
                  value={form.name}
                  placeholder={t('例如：支付专员')}
                  onChange={(event) => setForm({ ...form, name: event.target.value })}
                />
              </label>
              <div className="specialists-field-row">
                <label className="specialists-field">
                  <span>{t('类型')}</span>
                  <select
                    className="text-input"
                    value={form.kind}
                    onChange={(event) =>
                      setForm({ ...form, kind: event.target.value as SpecialistKind })
                    }
                  >
                    <option value="general">{t('全能（无固定归属，像你本人一样调用全部资源）')}</option>
                    <option value="product">{t('产品（管一个仓库/一条产品线）')}</option>
                    <option value="scenario">{t('场景（管一类业务场景）')}</option>
                  </select>
                </label>
                <label className="specialists-field">
                  <span>{t('工作方式')}</span>
                  <select
                    className="text-input"
                    value={form.autonomy}
                    onChange={(event) =>
                      setForm({ ...form, autonomy: event.target.value as SpecialistAutonomy })
                    }
                  >
                    <option value="partner">{t('受托伙伴（自主推进，工作台全自动）')}</option>
                    <option value="assisted">{t('逐步确认（每一步先问）')}</option>
                  </select>
                </label>
              </div>
              <label className="specialists-field">
                <span>{t('主仓库（可选；留空即自建工作区）')}</span>
                <input
                  className="text-input mono"
                  value={form.primaryRoot}
                  placeholder={t('要接一个已有仓库时才填这里，填绝对路径')}
                  onChange={(event) => setForm({ ...form, primaryRoot: event.target.value })}
                />
                {form.primaryRoot.trim() ? null : (
                  <span className="specialists-hint">
                    {t('不填 = 为它单独建一个工作区（文档/Pilot/specialists/spec-<id>），不占用你现有的任何工作区')}
                  </span>
                )}
              </label>
              <label className="specialists-field">
                <span>{t('成员仓库（每行一个，可留空）')}</span>
                <textarea
                  className="text-input mono specialists-textarea"
                  value={form.memberRoots}
                  onChange={(event) => setForm({ ...form, memberRoots: event.target.value })}
                />
              </label>
              <label className="specialists-field">
                <span>{t('业务词（逗号分隔；用户说到这些词时优先派给它）')}</span>
                <input
                  className="text-input"
                  value={form.keywords}
                  placeholder={t('支付、发票、对账')}
                  onChange={(event) => setForm({ ...form, keywords: event.target.value })}
                />
              </label>
              <div className="specialists-field-row">
                <div className="specialists-field">
                  <span>{t('负责范围')}</span>
                  <span className="specialists-hint">
                    {t('在下方「工作区范围」与「远程 Pilot 范围」里选。')}
                  </span>
                </div>
              </div>
              <div className="specialists-field">
                <span>{t('开放给它的资源（默认全开；关掉的那一路，工具层会直接拒绝）')}</span>
                {CAPABILITY_ORDER.map((capability) => (
                  <label key={capability} className="plugins-checkbox">
                    <input
                      type="checkbox"
                      checked={form.capabilities.includes(capability)}
                      onChange={() =>
                        setForm({
                          ...form,
                          capabilities: toggleCapability(form.capabilities, capability),
                        })
                      }
                    />
                    {capabilityLabel(capability)}
                  </label>
                ))}
              </div>
              <div className="specialists-field">
                <span>{t('工作区范围')}</span>
                <label className="plugins-checkbox">
                  <input
                    type="radio"
                    name="specialist-workspace-scope"
                    checked={form.scope === 'all'}
                    onChange={() => setForm({ ...form, scope: 'all' })}
                  />
                  {t('全部工作区（以后新增的也自动授权）')}
                </label>
                <label className="plugins-checkbox">
                  <input
                    type="radio"
                    name="specialist-workspace-scope"
                    checked={form.scope === 'selected'}
                    onChange={() => setForm({ ...form, scope: 'selected' })}
                  />
                  {t('只勾选的几个（以后新增的需要回来单独勾选）')}
                </label>
                {form.scope === 'roots' ? (
                  // 旧档：不选这一项就会在保存时被默默放宽成上面某一档，所以显式留下来。
                  <label className="plugins-checkbox">
                    <input type="radio" name="specialist-workspace-scope" checked readOnly />
                    {t('旧设置：只主仓库与成员仓库（选中上面任一项即放弃这一档）')}
                  </label>
                ) : null}
                {form.scope === 'selected' ? (
                  <>
                    {workspaceChoices.map((entry) => (
                      <label key={entry.path} className="plugins-checkbox">
                        <input
                          type="checkbox"
                          checked={form.workspacePaths.includes(entry.path)}
                          onChange={() =>
                            setForm({
                              ...form,
                              workspacePaths: toggleValue(form.workspacePaths, entry.path),
                            })
                          }
                        />
                        {entry.name === entry.path ? entry.path : `${entry.name} · ${entry.path}`}
                      </label>
                    ))}
                    {form.workspacePaths
                      .filter((path) => !workspaceChoices.some((entry) => entry.path === path))
                      .map((path) => (
                        // 已经存了但当前列表里没有（工作区被移除/换了机器）：仍列出来，方便取消。
                        <label key={path} className="plugins-checkbox">
                          <input
                            type="checkbox"
                            checked
                            onChange={() =>
                              setForm({
                                ...form,
                                workspacePaths: toggleValue(form.workspacePaths, path),
                              })
                            }
                          />
                          {t('{v1}（已保存，当前不在列表）', { v1: path })}
                        </label>
                      ))}
                    {workspaceChoices.length === 0 && form.workspacePaths.length === 0 ? (
                      <span className="specialists-hint">
                        {t('现在没有可勾的工作区；急着新建可以选「全部」，以后新增的会自动在内。')}
                      </span>
                    ) : null}
                  </>
                ) : null}
              </div>
              <div className="specialists-field">
                <span>{t('远程 Pilot 范围')}</span>
                <label className="plugins-checkbox">
                  <input
                    type="radio"
                    name="specialist-remote-scope"
                    checked={form.remoteScope === 'all'}
                    onChange={() => setForm({ ...form, remoteScope: 'all' })}
                  />
                  {t('全部远程（以后新配对的也自动授权）')}
                </label>
                <label className="plugins-checkbox">
                  <input
                    type="radio"
                    name="specialist-remote-scope"
                    checked={form.remoteScope === 'selected'}
                    onChange={() => setForm({ ...form, remoteScope: 'selected' })}
                  />
                  {t('只勾选的几台（以后新配对的需要回来单独勾选）')}
                </label>
                {form.remoteScope === 'selected' ? (
                  <>
                    {remoteChoices.map((entry) => (
                      <label key={entry.id} className="plugins-checkbox">
                        <input
                          type="checkbox"
                          checked={form.remoteHostIds.includes(entry.id)}
                          onChange={() =>
                            setForm({
                              ...form,
                              remoteHostIds: toggleValue(form.remoteHostIds, entry.id),
                            })
                          }
                        />
                        {entry.name}
                        {' · '}
                        {entry.kind === 'cli' ? t('常驻节点') : t('桌面版')}
                      </label>
                    ))}
                    {form.remoteHostIds
                      .filter((id) => !remoteChoices.some((entry) => entry.id === id))
                      .map((id) => (
                        <label key={id} className="plugins-checkbox">
                          <input
                            type="checkbox"
                            checked
                            onChange={() =>
                              setForm({ ...form, remoteHostIds: toggleValue(form.remoteHostIds, id) })
                            }
                          />
                          {t('{v1}（已保存，当前不在列表）', { v1: id })}
                        </label>
                      ))}
                    {remoteHosts === undefined ? (
                      <span className="specialists-hint">
                        {t('当前拿不到远程主机列表（宿主没接远程通道），这里只能看到并取消已保存的机器。')}
                      </span>
                    ) : remoteChoices.length === 0 && form.remoteHostIds.length === 0 ? (
                      <span className="specialists-hint">
                        {t('还没有配对过远程 Pilot；选「全部」也可以先保存，之后新配对的会自动在内。')}
                      </span>
                    ) : null}
                  </>
                ) : null}
              </div>
              <label className="specialists-field">
                <span>{t('目标（每行一条，写成「做什么 | 检查命令」，命令可留空）')}</span>
                <textarea
                  className="text-input mono specialists-textarea"
                  value={form.goals}
                  placeholder={t('新订单链路可用 | npm test -- orders')}
                  onChange={(event) => setForm({ ...form, goals: event.target.value })}
                />
              </label>
              <div className="specialists-form-actions">
                <button type="button" className="button primary" disabled={busy} onClick={() => void save()}>
                  {form.id ? t('保存') : t('创建')}
                </button>
                <button type="button" className="button ghost" disabled={busy} onClick={() => setForm(null)}>
                  {t('取消')}
                </button>
              </div>
            </div>
          ) : workbenchSpecialist ? (
            <SpecialistWorkbench
              specialist={workbenchSpecialist}
              desk={deskFor(workbenchSpecialist.id)}
              workspaces={workspaces}
              remoteHosts={remoteHosts ?? []}
              onClose={() => setWorkbenchId(null)}
              onOpenDesk={() => {
                const desk = deskFor(workbenchSpecialist.id)
                if (!desk) return
                onOpenDesk({
                  specialist: workbenchSpecialist,
                  sessionId: desk.sessionId,
                  workspacePath: desk.workspacePath,
                })
              }}
              onOpenSession={(workspacePath, sessionId) => onOpenSession?.(workspacePath, sessionId)}
              onOpenRemoteSession={(hostId, sessionId) =>
                onOpenRemoteSession?.(hostId, sessionId)
              }
              onNotice={onNotice}
              onError={onError}
            />
          ) : selected ? (
            <div className="specialists-view">
              <div className="specialists-view-head">
                <div className="specialists-view-head-main">
                  <h2>{selected.name}</h2>
                  <p className="specialists-view-sub">
                    {kindLabel(selected.kind)} · {autonomyLabel(selected.autonomy)} · {stageLabel(selected.stage)}
                  </p>
                </div>
                {/* 新建即建台，正常情况下这里一定已有工作台；文案保留兜底分支，
                    是因为旧存档（本轮之前的记录）可能还没绑会话。 */}
                <div className="specialists-view-actions">
                  <button
                    type="button"
                    className="button primary"
                    disabled={busy}
                    onClick={() => {
                      // 已有工作台就进资源调度台；旧记录还没建台的，先建再进对话。
                      if (deskFor(selected.id)) {
                        setWorkbenchId(selected.id)
                        return
                      }
                      void openDesk(selected)
                    }}
                  >
                    {deskFor(selected.id) ? t('进入工作台') : t('准备工作台')}
                  </button>
                  <button
                    type="button"
                    className="button ghost small"
                    disabled={busy}
                    onClick={() => setForm(toForm(selected))}
                  >
                    <PencilIcon width={13} height={13} />
                    {t('编辑')}
                  </button>
                  <button
                    type="button"
                    className="button ghost small danger"
                    disabled={busy}
                    onClick={() => void remove(selected)}
                  >
                    <TrashIcon width={13} height={13} />
                    {t('删除')}
                  </button>
                </div>
              </div>

              <div className="specialists-block">
                <h3>{t('工作台')}</h3>
                {(() => {
                  const desk = deskFor(selected.id)
                  if (!desk) {
                    return (
                      <p className="specialists-block-hint">
                        {t(
                          '这条专员还没有工作台（旧版创建的记录）。点「准备工作台」会在它自己的专属目录开一条常驻会话，之后一直复用这一条。',
                        )}
                      </p>
                    )
                  }
                  return (
                    <div className="specialists-desk">
                      <div className="specialists-desk-line" title={desk.workspacePath}>
                        <span className="specialists-desk-title">{sessionTitle(desk.sessionId)}</span>
                        <span className="specialists-desk-path">{workspaceName(desk.workspacePath)}</span>
                      </div>
                      <p className="specialists-block-hint">
                        {selected.primaryRoot.trim()
                          ? t('这条工作台落在它的主仓库里。')
                          : t('这条工作台的目录：{v1}（它自己的专属目录，不和其它工作区混用）', {
                              v1: desk.workspacePath,
                            })}
                      </p>
                      <p className="specialists-block-hint">
                        {selected.autonomy === 'partner'
                          ? t('这条会话按「全部自动」运行：工具调用不再逐次弹授权卡，硬边界（路径、受保护配置、外发）仍然生效。')
                          : t('这条会话按「逐步确认」运行：每一步工具调用都会先问你。')}
                      </p>
                    </div>
                  )
                })()}
              </div>

              <div className="specialists-block">
                <h3>{t('绑定会话')}</h3>
                <p className="specialists-block-hint">
                  {t('一个专员一个工作台。把别的已有会话挂给它，或者换一条。')}
                </p>
                <div className="specialists-bind">
                  <select
                    className="text-input"
                    value={bindTarget}
                    onChange={(event) => setBindTarget(event.target.value)}
                  >
                    <option value="">{t('不绑定任何会话')}</option>
                    {sessionOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="button ghost small"
                    disabled={busy || bindTarget === selected.sessionId}
                    onClick={() => void bind(selected, bindTarget)}
                  >
                    {bindTarget ? t('绑定') : t('解绑')}
                  </button>
                </div>
                {selected.sessionId ? (
                  <p className="specialists-block-meta">
                    {t('当前绑定：{v1}', { v1: sessionTitle(selected.sessionId) })}
                  </p>
                ) : null}
              </div>

              <div className="specialists-block">
                <h3>{t('负责什么')}</h3>
                <div className="specialists-kv">
                  <span>{t('主仓库')}</span>
                  {selected.primaryRoot ? (
                    <code className="specialists-path">{selected.primaryRoot}</code>
                  ) : (
                    <span className="specialists-block-hint">{t('未锚定 · 全能员工')}</span>
                  )}
                </div>
                {selected.memberRoots.length > 0 ? (
                  <div className="specialists-kv">
                    <span>{t('成员仓库')}</span>
                    <div className="specialists-paths">
                      {selected.memberRoots.map((root) => (
                        <code key={root} className="specialists-path">
                          {root}
                        </code>
                      ))}
                    </div>
                  </div>
                ) : null}
                {selected.keywords && selected.keywords.length > 0 ? (
                  <div className="specialists-kv">
                    <span>{t('业务词')}</span>
                    <div className="specialists-tags">
                      {selected.keywords.map((word) => (
                        <span key={word} className="specialists-tag">
                          {word}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}
                <div className="specialists-kv">
                  <span>{t('目标')}</span>
                  {selected.goals.length === 0 ? (
                    <span className="specialists-block-hint">{t('还没写目标。')}</span>
                  ) : (
                    <ul className="specialists-goals">
                      {selected.goals.map((goal) => (
                        <li key={`${goal.text}-${goal.check}`}>
                          <span>{goal.text}</span>
                          {goal.check ? <code className="specialists-path">{goal.check}</code> : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="unified-empty compact specialists-empty-detail">
              <UsersIcon width={20} height={20} />
              <span>{t('选一个专员看详情，或者新建一个。')}</span>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}

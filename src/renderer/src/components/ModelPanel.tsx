import { useEffect, useRef, useState } from 'react'
import type {
  ConnectionTestResult,
  JudgeProvider,
  ModelBalanceState,
  ModelResource,
  ModelResourceInput,
  SettingsUpdate,
  SettingsView,
} from '../../../shared/types'
import {
  MODEL_TAG_MAX_LENGTH,
  modelOptionLabel,
  normalizeModelTag,
} from '../../../shared/model-label'
import { rechargeUrlFor } from '../../../shared/recharge-links'
import {
  ArrowUpRightIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronIcon,
  EyeIcon,
  EyeOffIcon,
  RefreshIcon,
  XIcon,
} from '../icons'
import { t } from '../i18n'
import { BillingPanel, balanceRowText, balanceSummary } from './BillingPanel'
import { Field } from './form-fields'
import { ModelNameField } from './ModelNameField'
import { SelectMenu } from './SelectMenu'

const MAX_MODEL_RESOURCES = 12
const MAX_EVALUATION_MODELS = 6

/**
 * One editable model endpoint. Session, review and evaluation roles all point
 * at these rows; the stored key never reaches the renderer.
 */
interface ResourceDraft extends JudgeProvider {
  /** 四字以内的短标签，只用于辨识。 */
  tag: string
  apiKey: string
  clearKey: boolean
  /** 盘上有密文但这台机器解不开（主进程汇报），重填一次即可恢复。 */
  keyUnreadable?: boolean
  /** 进入模型页时是否自动查这张卡片的余额。每张卡片自己的开关。 */
  autoRefreshBalance: boolean
}

const EVALUATION_LABELS = [
  t("第一评估"),
  t("第二评估"),
  t("第三评估"),
  t("第四评估"),
  t("第五评估"),
  t("第六评估"),
]

function newResourceDraft(): ResourceDraft {
  return {
id: crypto.randomUUID(),
label: '',
baseUrl: '',
model: '',
tag: '',
enabled: true,
hasKey: false,
keyHint: '',
apiKey: '',
clearKey: false,
autoRefreshBalance: true,
  }
}

function resourceTitle(resource: ResourceDraft): string {
  return resource.label.trim() || resource.model.trim() || t("未命名模型")
}

/** 评估槽位至少显示两个空位，和落到设置里的回显保持一致。 */
function evaluationDraft(ids: string[], resources: { id: string }[]): string[] {
  const valid = ids.filter((id) => resources.some((resource) => resource.id === id))
  return valid.length >= 2 ? valid : [...valid, ...Array(2 - valid.length).fill('')]
}

/**
 * 已落盘的一条资源，重新提交时原样带上。
 *
 * 不带 apiKey 等于「保留已存的密钥」——这是保存单张卡片时，其余条目
 * 用副本占位而不丢密钥的前提。
 */
function savedResourceInput(
  resource: SettingsView['modelResources'][number],
): ModelResourceInput {
  return {
    id: resource.id,
    label: resource.label,
    baseUrl: resource.baseUrl,
    model: resource.model,
    tag: resource.tag,
    enabled: resource.enabled,
    autoRefreshBalance: resource.autoRefreshBalance !== false,
  }
}

/**
 * 单张卡片保存时提交的资源列表。
 *
 * 主进程的 applyModelResources 是整体替换语义（少传一张就等于删掉它），所以
 * 没被提交的卡片要按已落盘值补齐；密钥留空即「保留原值」。还没落盘的草稿
 * （其余新卡）直接跳过，否则会拿空地址去校验整份列表。
 */
export function resourceSaveInputs(
  drafts: ResourceDraft[],
  draftIds: Set<string>,
  persisted: ModelResource[],
): ModelResourceInput[] {
  const savedById = new Map(persisted.map((item) => [item.id, item]))
  return drafts.flatMap((resource) => {
    if (!draftIds.has(resource.id)) {
      const saved = savedById.get(resource.id)
      return saved ? [savedResourceInput(saved)] : []
    }
    return [
      {
        id: resource.id,
        label: resource.label.trim(),
        baseUrl: resource.baseUrl.trim(),
        model: resource.model.trim(),
        tag: resource.tag.trim(),
        enabled: resource.enabled,
        autoRefreshBalance: resource.autoRefreshBalance !== false,
        ...(resource.clearKey
          ? { apiKey: null }
          : resource.apiKey.trim()
            ? { apiKey: resource.apiKey.trim() }
            : {}),
      },
    ]
  })
}

/**
 * 把单张卡片的「自动刷新余额」开关值写进待提交载荷。
 *
 * 单点开关是「先 setState 再落盘」，而 setState 要到下一次渲染才生效，
 * 所以提交时读到的 resources 还是点之前的值；不在这里显式覆盖，选的「关」
 * 会被旧值「开」覆盖掉，下次进入页面又自动查询。
 */
export function applyAutoRefresh(
  inputs: ModelResourceInput[],
  id: string,
  next: boolean,
): ModelResourceInput[] {
  return inputs.map((entry) =>
    entry.id === id ? { ...entry, autoRefreshBalance: next } : entry,
  )
}

/**
 * 「模型」页：会话、复盘和评估引用的全部端点。
 *
 * 这块表单原先挂在设置弹窗的第一个分组里，改一次模型要先开设置、再翻到分组。
 * 模型是最常改的一项，所以自成页面挂在左下角；保存只提交模型字段，
 * 不会顺带把沙箱、学习、通知那些还没改的草稿一起落盘。
 */
export function ModelPanel({
  settings,
  focusMissingKeyAt,
  onSaved,
  onNotice,
  onError,
}: {
  settings: SettingsView
  /**
   * 一次性聚焦信号（时间戳）。点发送被「没有可用密钥」拦下时递增它，
   * 直接从设置框跳到这里并把光标放到缺密钥那一行的输入框：用户在聊天框
   * 里点了一次发送，不该再自己找一遍密钥在哪。0/缺省 = 不聚焦。
   */
  focusMissingKeyAt?: number
  onSaved: (view: SettingsView) => void
  /** 保存成功后的轻提示：这个页面没有「关闭」动作，不给反馈会像没生效。 */
  onNotice?: (message: string) => void
  onError: (message: string) => void
}) {
  const [resources, setResources] = useState<ResourceDraft[]>(() =>
settings.modelResources.map((resource) => ({
  ...resource,
  // 主进程给的是可选字段；进界面统一收窄成显式 boolean（缺省 = 开）。
  autoRefreshBalance: resource.autoRefreshBalance !== false,
  apiKey: '',
  clearKey: false,
})),
  )
  const [sessionModelId, setSessionModelId] = useState(settings.sessionModelId)
  const [evaluationIds, setEvaluationIds] = useState<string[]>(() =>
    evaluationDraft(settings.evaluationModelIds, settings.modelResources),
  )
  const [reviewModelId, setReviewModelId] = useState(settings.reviewModelId)
  const [observerModelId, setObserverModelId] = useState(settings.observerModelId ?? '')
  const [resourceTesting, setResourceTesting] = useState('')
  const [resourceResults, setResourceResults] = useState<
Record<string, ConnectionTestResult | null>
  >({})
  const [resourceBalanceTesting, setResourceBalanceTesting] = useState<string[]>([])
  const [resourceBalances, setResourceBalances] = useState<
Record<string, ModelBalanceState | null>
  >({})
  const [autoReflect, setAutoReflect] = useState(settings.autoReflect)
  const [newResourceId, setNewResourceId] = useState('')
  /**
   * 哪些卡片正展开着编辑表单。默认全收起（一行摘要），只有点「编辑」或点
   * 「添加模型资源」才展开：模型是轮换着用的一条条线路，一次看全所有输入框
   * 只会让人找不到当前在用哪一条。
   */
  const [expandedIds, setExpandedIds] = useState<string[]>([])
  const toggleExpanded = (id: string) =>
    setExpandedIds((list) =>
      list.includes(id) ? list.filter((item) => item !== id) : [...list, id],
    )
  const expandResource = (id: string) =>
    setExpandedIds((list) => (list.includes(id) ? list : [...list, id]))
/**
 * 哪些卡片的密钥正在以明文显示（按资源 id，一张卡片各自一把钥匙）。
 *
 * 只影响 `type`，不改值也不落盘：切换时 React 拿的还是同一份受控字符串，
 * 所以来回点几次不会丢已敲进去的字符，也不会把明文带进设置视图。
 */
const [revealedKeys, setRevealedKeys] = useState<string[]>([])
const toggleKeyReveal = (id: string) =>
  setRevealedKeys((list) =>
    list.includes(id) ? list.filter((item) => item !== id) : [...list, id],
  )
  const pendingResourceFocus = useRef('')
  /** 正在保存的是哪一张卡片 / 哪一个分组，好让只有那一个按钮转圈。 */
  const [savingTarget, setSavingTarget] = useState('')
  const [error, setError] = useState('')
  const pageRef = useRef<HTMLDivElement>(null)
  /** 已处理过的一次性聚焦信号，避免 resources 变动时重复回焦。 */
  const handledFocusAt = useRef(0)

  useEffect(() => {
const id = pendingResourceFocus.current
if (!id) return
/* 折叠态没有输入框：先把这一行展开，下一轮渲染后再聚焦。 */
if (!expandedIds.includes(id)) {
  expandResource(id)
  return
}
pendingResourceFocus.current = ''
const body = pageRef.current
const row = body?.querySelector<HTMLElement>(`[data-resource-id="${id}"]`)
if (!body || !row) return
body.scrollTo({ top: 0 })
row.querySelector('input')?.focus({ preventScroll: true })
  }, [resources, expandedIds])

  const sessionResource =
resources.find((resource) => resource.id === sessionModelId) ?? resources[0]

  /**
   * 从「点发送却没密钥」跳过来时，直接站到该填的那一格。
   * 会话模型缺密钥就聚焦它，否则第一行；都已经有密钥时只停留在这页，不抢焦点。
   *
   * `handledFocusAt` 是为了不在用户敲字时反复回焦：resources 每改一个字符就变，
   * 光看依赖数组的话，刚输入第一个字就会被 scrollIntoView 拉回行中间。
   */
  useEffect(() => {
if (!focusMissingKeyAt || handledFocusAt.current === focusMissingKeyAt) return
const body = pageRef.current
if (!body) return
const lacking = resources.find(
  (resource) => !resource.hasKey && !resource.apiKey.trim(),
)
if (!lacking) {
  handledFocusAt.current = focusMissingKeyAt
  return
}
/* 缺密钥的那一行如果收着，先展开它，等它渲染出来再聚焦输入框。 */
if (!expandedIds.includes(lacking.id)) {
  expandResource(lacking.id)
  return
}
handledFocusAt.current = focusMissingKeyAt
const row = body.querySelector<HTMLElement>(`[data-resource-id="${lacking.id}"]`)
if (!row) return
row.scrollIntoView({ block: 'center' })
row.querySelector<HTMLInputElement>('[data-key-input]')?.focus({ preventScroll: true })
  }, [focusMissingKeyAt, resources, expandedIds])
  const sessionModel = sessionResource?.model.trim() || ''
  const effectiveHasKey = sessionResource
? sessionResource.hasKey || Boolean(sessionResource.apiKey.trim())
: settings.hasKey

  /** 已落盘的一条资源；卡片级保存时，没被提交的卡片靠它占位。 */
  const persistedById = new Map(settings.modelResources.map((item) => [item.id, item]))

  /** 单张卡片的输入校验：只要求这一张填齐，别的卡片可能还是没保存的空草稿。 */
  const draftProblem = (draft: ResourceDraft): string => {
    const address = draft.baseUrl.trim()
    if (!address || !draft.model.trim()) {
      return t("这张卡片要填写接口地址和模型名。")
    }
    try {
      const url = new URL(address)
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
        throw new Error('invalid')
      }
    } catch {
      return t("接口地址必须是 http:// 或 https:// 地址：{v1}", { v1: address })
    }
    return ''
  }

  /** 提交用的资源列表：只带上被保存的那张的草稿，其余按已落盘值占位。 */
  const resourceInputs = (draftIds: Set<string>): ModelResourceInput[] =>
    resourceSaveInputs(resources, draftIds, settings.modelResources)

  /** 落盘后主进程会改写指向（停用或删除会自动回落），界面上的选择要跟上。 */
  const syncSelection = (view: SettingsView) => {
    const exists = (id: string) => view.modelResources.some((item) => item.id === id)
    setSessionModelId((current) => (exists(current) ? current : view.sessionModelId))
    setReviewModelId((current) => (current && !exists(current) ? view.reviewModelId : current))
    setObserverModelId((current) =>
      current && !exists(current) ? (view.observerModelId ?? '') : current,
    )
    setEvaluationIds((current) =>
      evaluationDraft(
        current.filter((id) => !id || exists(id)),
        view.modelResources,
      ),
    )
  }

  const persist = async (
    input: SettingsUpdate,
    target: string,
  ): Promise<SettingsView | null> => {
    setError('')
    setSavingTarget(target)
    try {
      const view = await window.pilot.updateSettings(input)
      onSaved(view)
      return view
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setError(message)
      onError(message)
      return null
    } finally {
      setSavingTarget('')
    }
  }

  /** 保存一张卡片：只提交这一张的草稿，其余卡片按已落盘值原样带上。 */
  const saveResource = async (draft: ResourceDraft) => {
    const problem = draftProblem(draft)
    if (problem) {
      setError(problem)
      return
    }
    const inputs = resourceInputs(new Set([draft.id]))
    if (!inputs.some((entry) => entry.enabled !== false)) {
      setError(t("至少要有一张卡片处于启用状态。"))
      return
    }
    const view = await persist({ modelResources: inputs }, `resource:${draft.id}`)
    if (!view) return
    const stored = view.modelResources.find((item) => item.id === draft.id)
    if (stored) {
      // 只回填这一张：其它卡片上还没保存的编辑必须留在界面上，不能被一次保存抹掉。
      setResources((list) =>
        list.map((item) =>
          item.id === draft.id
            ? {
                ...item,
                label: stored.label,
                baseUrl: stored.baseUrl,
                model: stored.model,
                tag: stored.tag,
                enabled: stored.enabled,
                hasKey: stored.hasKey,
                keyHint: stored.keyHint,
                keyUnreadable: stored.keyUnreadable,
                autoRefreshBalance: stored.autoRefreshBalance !== false,
                apiKey: '',
                clearKey: false,
              }
            : item,
        ),
      )
    } else {
      setResources(
        view.modelResources.map((item) => ({
          ...item,
          autoRefreshBalance: item.autoRefreshBalance !== false,
          apiKey: '',
          clearKey: false,
        })),
      )
    }
    setResourceResults((current) => {
      const next = { ...current }
      delete next[draft.id]
      return next
    })
    setResourceBalances((current) => {
      const next = { ...current }
      delete next[draft.id]
      return next
    })
    if (newResourceId === draft.id) setNewResourceId('')
    /* 保存后收起成一行摘要，并立刻重查一次余额（新的密钥/地址刚生效）。 */
    setExpandedIds((list) => list.filter((id) => id !== draft.id))
    syncSelection(view)
    if (stored && stored.autoRefreshBalance !== false) {
      void checkResourceBalance({ ...draft, ...stored, apiKey: '', clearKey: false })
    }
    onNotice?.(t("这张卡片已保存。"))
  }

  /** 会话、复盘与观察者只是引用关系，单独提交，不重写资源列表。 */
  const saveSelection = async () => {
    const missing = [sessionModelId, reviewModelId, observerModelId].find(
      (id) => id && !persistedById.has(id),
    )
    if (missing) {
      setError(t("请先保存这张模型卡片，再选择它。"))
      return
    }
    const session = persistedById.get(sessionModelId)
    const view = await persist(
      {
        sessionModelId,
        reviewModelId,
        observerModelId,
        ...(session ? { classifierModel: session.model } : {}),
      },
      'selection',
    )
    if (!view) return
    syncSelection(view)
    onNotice?.(t("会话、复盘与观察者已保存。"))
  }

  const saveEvaluation = async () => {
    const selected = evaluationIds.map((id) => id.trim()).filter(Boolean)
    if (new Set(selected).size !== selected.length) {
      setError(t("同一个模型资源不能重复作为评估模型。"))
      return
    }
    if (selected.some((id) => !persistedById.has(id))) {
      setError(t("请先保存这张模型卡片，再选择它。"))
      return
    }
    const view = await persist({ evaluationModelIds: selected }, 'evaluation')
    if (!view) return
    syncSelection(view)
    onNotice?.(t("评估模型已保存。"))
  }

  const patchResource = (id: string, patch: Partial<ResourceDraft>) => {
setResources((list) => list.map((item) => (item.id === id ? { ...item, ...patch } : item)))
if (id === newResourceId) setNewResourceId('')
if (patch.clearKey || patch.apiKey !== undefined) {
  setResourceResults((current) => ({ ...current, [id]: null }))
}
  }

  const addResource = () => {
if (resources.length >= MAX_MODEL_RESOURCES) return
const draft = newResourceDraft()
pendingResourceFocus.current = draft.id
setNewResourceId(draft.id)
/* 新增的卡片直接展开：空卡片收成一行没东西可看。 */
expandResource(draft.id)
setResources((list) => (list.length >= MAX_MODEL_RESOURCES ? list : [draft, ...list]))
  }

  /** 删除卡片会立刻落盘：这一页已经没有统一保存按钮，只改界面等于删不掉。 */
  const removeResource = async (id: string) => {
    if (resources.length <= 1) return
    if (persistedById.has(id)) {
      const remaining = settings.modelResources
        .filter((item) => item.id !== id)
        .map(savedResourceInput)
      if (remaining.length === 0) {
        setError(t("至少要保留一张已保存的模型卡片。"))
        return
      }
      const view = await persist({ modelResources: remaining }, `resource:${id}`)
      if (!view) return
      syncSelection(view)
      onNotice?.(t("模型卡片已删除。"))
    }
    const rest = resources.filter((resource) => resource.id !== id)
    setResources(rest)
    setResourceResults((current) => {
      const next = { ...current }
      delete next[id]
      return next
    })
    setResourceBalances((current) => {
      const next = { ...current }
      delete next[id]
      return next
    })
    if (newResourceId === id) setNewResourceId('')
    setExpandedIds((list) => list.filter((item) => item !== id))
    const fallback = rest[0]?.id ?? ''
    setSessionModelId((current) => (current === id ? fallback : current))
    setReviewModelId((current) => (current === id ? '' : current))
    setObserverModelId((current) => (current === id ? '' : current))
    setEvaluationIds((current) => current.map((value) => (value === id ? '' : value)))
  }

  const testResource = async (resource: ResourceDraft) => {
setResourceTesting(resource.id)
setResourceResults((current) => ({ ...current, [resource.id]: null }))
try {
  const result = await window.pilot.testConnection({
    ...(resource.apiKey.trim() ? { apiKey: resource.apiKey.trim() } : {}),
    ...(resource.baseUrl.trim() ? { baseUrl: resource.baseUrl.trim() } : {}),
    ...(resource.model.trim() ? { model: resource.model.trim() } : {}),
    ...(resource.hasKey ? { providerId: resource.id } : {}),
  })
  setResourceResults((current) => ({ ...current, [resource.id]: result }))
} catch (caught) {
  const message = caught instanceof Error ? caught.message : String(caught)
  setResourceResults((current) => ({
    ...current,
    [resource.id]: { ok: false, message },
  }))
} finally {
  setResourceTesting('')
}
  }

  const checkResourceBalance = async (resource: ResourceDraft) => {
setResourceBalanceTesting((list) =>
  list.includes(resource.id) ? list : [...list, resource.id],
)
setResourceBalances((current) => ({ ...current, [resource.id]: null }))
try {
  const result = await window.pilot.judgeBalance({
    ...(resource.apiKey.trim() ? { apiKey: resource.apiKey.trim() } : {}),
    ...(resource.baseUrl.trim() ? { baseUrl: resource.baseUrl.trim() } : {}),
    ...(resource.model.trim() ? { model: resource.model.trim() } : {}),
    ...(resource.hasKey ? { providerId: resource.id } : {}),
  })
  setResourceBalances((current) => ({ ...current, [resource.id]: result }))
} catch (caught) {
  setResourceBalances((current) => ({
    ...current,
    [resource.id]: {
      ok: false,
      available: false,
      entries: [],
      source: '',
      fetchedAt: new Date().toISOString(),
      error: 'error',
      errorDetail: caught instanceof Error ? caught.message : String(caught),
    },
  }))
} finally {
  setResourceBalanceTesting((list) => list.filter((item) => item !== resource.id))
}
  }

  /**
   * 单张卡片的「自动刷新余额」开关：只影响进入模型页与保存这张卡片后要不要
   * 自动查余额，不改它的启用状态，也不影响其它卡片。已落盘的卡片点击即保存。
   */
  const toggleResourceAutoRefresh = async (resource: ResourceDraft, next: boolean) => {
    patchResource(resource.id, { autoRefreshBalance: next })
    if (!persistedById.has(resource.id)) return
    // resourceInputs 读的是本次渲染的 resources（点之前的值），setState 不会立刻
    // 改掉它：不显式覆盖的话提交的仍是旧开关，落盘后下次进来又变回开。
    const inputs = applyAutoRefresh(
      resourceInputs(new Set([resource.id])),
      resource.id,
      next,
    )
    const view = await persist(
      { modelResources: inputs },
      `resource-auto-refresh:${resource.id}`,
    )
    if (!view) {
      patchResource(resource.id, { autoRefreshBalance: !next })
      return
    }
    if (!next) {
      // 关掉后不再自动查，列表里残留的旧结果也一并清掉；行内刷新仍可手动查。
      setResourceBalances((current) => {
        const kept = { ...current }
        delete kept[resource.id]
        return kept
      })
      setResourceBalanceTesting((list) => list.filter((item) => item !== resource.id))
    }
  }

  /**
   * 进入页面时把开启了自动刷新的资源余额拉一次：摘要行直接就能看到余额或套餐
   * 剩余（GLM Coding Plan 的 5 小时 / 每周额度），不用先展开每一张卡片。行内
   * 的「刷新余额」按钮随时可以再查一次。
   */
  useEffect(() => {
    for (const resource of resources) {
      // 每张卡片各自的开关：关掉的跳过，行内「刷新余额」仍可手动查。
      if (resource.autoRefreshBalance === false) continue
      if (!resource.hasKey || !resource.baseUrl.trim()) continue
      void checkResourceBalance(resource)
    }
    // 只在进入页面时跑一次：resources 后续的每一次改动都对应一次显式操作。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 页面每次切进来都会重新挂载，所以上面这个 effect 就是「进入模型页默认刷新余额」
  // 的入口：每张已保存的卡片都会立刻查一次余额（GLM 套餐读到的是 5 小时 / 每周
  // 剩余），加载中摘要行写「查询中…」，不需要用户先点刷新。

  const setEvaluationAt = (index: number, id: string) => {
setEvaluationIds((list) => list.map((value, at) => (at === index ? id : value)))
  }

  const addEvaluation = () => {
setEvaluationIds((list) => (list.length >= MAX_EVALUATION_MODELS ? list : [...list, '']))
  }

  const removeEvaluation = (index: number) => {
setEvaluationIds((list) => (list.length <= 1 ? list : list.filter((_, at) => at !== index)))
  }

  const modelSelectOptions = resources.map((resource) => ({
value: resource.id,
// 名称 · 标签：标签是给人看的，没填就只显示名称。
label: modelOptionLabel(
  `${resourceTitle(resource)} · ${resource.model || t("未配置")}`,
  resource.tag,
),
disabled: !resource.enabled,
  }))

  return (
    <div className="page panel-page model-page unified-page" ref={pageRef}>
      <div className="page-head">
        <div>
          <div className="page-eyebrow">
            <BrainIcon width={13} height={13} />
            {t("会话 · 复盘 · 评估")}
          </div>
          <h1>{t("模型")}</h1>
          <p>
            {t("所有模型都从这里配置。会话、复盘和评估只引用资源；密钥仅保存在本机并加密。")}
          </p>
        </div>
      </div>
      {error ? <div className="unified-error">{error}</div> : null}

      <section
        className="settings-section"
      >
        <div className="settings-section-head">
          <div>
            <h3>{t("模型资源")}</h3>
            <p>{t("所有模型都从这里统一配置。会话、复盘和评估只引用资源；密钥仅保存在本机并加密。")}</p>
          </div>
          <button
            type="button"
            className="button ghost small"
            onClick={addResource}
            disabled={resources.length >= MAX_MODEL_RESOURCES}
          >
            {t("添加模型资源")}
          </button>
        </div>

        <p className="model-resource-hint">
          {t("每张卡片右侧的开关决定进入模型页时是否自动查询它的余额；关闭后仍可用行内刷新按钮手动查询。")}
        </p>

        <div className="judge-list">
          {resources.map((resource) => {
            const expanded = expandedIds.includes(resource.id)
            const hasKey = Boolean(resource.hasKey || resource.apiKey)
            const balance = resourceBalances[resource.id]
            const balanceTesting = resourceBalanceTesting.includes(resource.id)
            const inUse = resource.id === sessionModelId
            // 官方服务商按接口地址推充值页；自建/中转地址推不出来就不显示入口。
            const rechargeUrl = rechargeUrlFor(resource.baseUrl)
            return (
            <div
              className={`judge-row${resource.id === newResourceId ? ' is-new' : ''}${expanded ? ' is-expanded' : ' is-collapsed'}`}
              key={resource.id}
              data-resource-id={resource.id}
              data-expanded={expanded ? 'true' : 'false'}
            >
              <div className="model-resource-head">
                <div className="model-resource-title">
                  <strong>{resourceTitle(resource)}</strong>
                  {resource.tag ? <span className="model-resource-tag">{resource.tag}</span> : null}
                  <span className="model-resource-sub">
                    {resource.model.trim() || t("未配置模型")}
                    {resource.enabled ? '' : ` · ${t("已停用")}`}
                  </span>
                </div>
                <div className="model-resource-side">
                  {/* 折叠态把余额/套餐剩余直接写在行里，省得为了看余额展开整张卡。 */}
                  {!expanded && balanceTesting ? (
                    <span className="model-resource-balance pending">{t("查询中…")}</span>
                  ) : !expanded && balance ? (
                    <span
                      className={`model-resource-balance${balance.ok ? ' ok' : ' failed'}`}
                      title={balance.errorDetail ?? balance.source}
                    >
                      {balanceRowText(balance)}
                    </span>
                  ) : null}
                  {rechargeUrl ? (
                    <button
                      type="button"
                      className="model-resource-recharge"
                      title={t("打开充值入口：{v1}", { v1: rechargeUrl })}
                      onClick={() => void window.pilot.openLink(rechargeUrl, true).catch(() => undefined)}
                    >
                      {t("充值")}
                      <ArrowUpRightIcon width={11} height={11} />
                    </button>
                  ) : null}
                  {inUse ? (
                    <span className="model-resource-inuse">
                      <i className="key-dot" />
                      {t("使用中")}
                    </span>
                  ) : null}
                  <span className={`key-state${hasKey ? ' ok' : ''}`}>
                    <i className="key-dot" />
                    {hasKey
                      ? t("已配置密钥")
                      : resource.keyUnreadable
                        ? t("密钥无法解密")
                        : t("缺少密钥")}
                  </span>
                  <button
                    type="button"
                    className={`model-refresh-switch${resource.autoRefreshBalance === false ? '' : ' is-on'}`}
                    role="switch"
                    aria-checked={resource.autoRefreshBalance !== false}
                    aria-label={t("自动刷新余额")}
                    title={
                      resource.autoRefreshBalance === false
                        ? t("自动刷新余额：关")
                        : t("自动刷新余额：开")
                    }
                    onClick={() =>
                      void toggleResourceAutoRefresh(
                        resource,
                        resource.autoRefreshBalance === false,
                      )
                    }
                  >
                    <i />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={balanceTesting ? t("查询中…") : t("刷新余额")}
                    title={balanceTesting ? t("查询中…") : t("刷新余额")}
                    onClick={() => void checkResourceBalance(resource)}
                    disabled={balanceTesting || !resource.baseUrl.trim() || !hasKey}
                  >
                    {balanceTesting ? (
                      <i className="spinner" />
                    ) : (
                      <RefreshIcon width={15} height={15} />
                    )}
                  </button>
                  <button
                    type="button"
                    className="button ghost small model-resource-edit"
                    aria-expanded={expanded}
                    onClick={() => toggleExpanded(resource.id)}
                  >
                    {expanded ? (
                      <ChevronDownIcon width={14} height={14} />
                    ) : (
                      <ChevronIcon width={14} height={14} />
                    )}
                    {expanded ? t("收起") : t("编辑")}
                  </button>
                </div>
              </div>
              {expanded ? (
              <>
              <div className="field-grid three">
                <Field label={t("名称")} hint={t("只在本机显示")}>
                  <input
                    className="text-input"
                    value={resource.label}
                    placeholder={t("例如 通义千问")}
                    onChange={(event) =>
                      patchResource(resource.id, { label: event.target.value })
                    }
                  />
                </Field>
                <Field label={t("模型")} hint={t("可从下拉选择，也可直接手填")}>
                  <ModelNameField
                    value={resource.model}
                    baseUrl={resource.baseUrl}
                    apiKey={resource.apiKey}
                    providerId={resource.hasKey ? resource.id : ''}
                    hasSavedKey={resource.hasKey}
                    onChange={(model) => patchResource(resource.id, { model })}
                  />
                </Field>
                <Field label={t("标签")} hint={t("最多四个字，如“个人”“公司A”")}>
                  <input
                    className="text-input"
                    value={resource.tag}
                    maxLength={MODEL_TAG_MAX_LENGTH}
                    placeholder={t("不超过四字")}
                    onChange={(event) =>
                      patchResource(resource.id, {
                        tag: normalizeModelTag(event.target.value),
                      })
                    }
                    spellCheck={false}
                  />
                </Field>
              </div>
              <Field label="Base URL" hint={t("OpenAI 兼容接口地址，也可填 Anthropic 协议地址（如 …/api/anthropic）")}>
                <input
                  className="text-input mono"
                  value={resource.baseUrl}
                  placeholder="https://dashscope.aliyuncs.com/compatible-mode/v1"
                  onChange={(event) =>
                    patchResource(resource.id, { baseUrl: event.target.value })
                  }
                  spellCheck={false}
                />
              </Field>
              <Field
                label="API Key"
                hint={
                  resource.hasKey
                    ? resource.keyHint
                    : resource.keyUnreadable
                      ? t("已保存，但本机解不开，请重新填写")
                      : t("仅保存在本机并加密")
                }
              >
                <div className="key-input-row">
                  <div className="key-field">
                    <input
                      className="text-input mono"
                      /* 明文/密文只切 type：值仍是 resource.apiKey 这一份受控字符串。 */
                      type={revealedKeys.includes(resource.id) ? 'text' : 'password'}
                      /* 定位用的稳定钩子：type 会变，input[type="password"] 就不再命中。 */
                      data-key-input=""
                      value={resource.apiKey}
                      placeholder={
                        resource.clearKey
                          ? t("保存后将清除 Key")
                          : resource.hasKey
                            ? t("{v1}（留空保持不变）", { v1: resource.keyHint })
                            : 'sk-...'
                      }
                      onChange={(event) =>
                        patchResource(resource.id, {
                          apiKey: event.target.value,
                          clearKey: false,
                        })
                      }
                      spellCheck={false}
                      autoComplete="off"
                    />
                    {/*
                      小眼睛贴着输入框右侧。没有草稿值时禁用：已保存的密钥只在主进程，
                      渲染层拿到的是 `keyHint`，点开也没有明文可看；与其点了没反应，
                      不如用 title 说明为什么看不到。
                    */}
                    <button
                      type="button"
                      className={`icon-button key-reveal${revealedKeys.includes(resource.id) ? ' is-selected' : ''}`}
                      aria-label={t("密钥明文可见性")}
                      aria-pressed={revealedKeys.includes(resource.id)}
                      disabled={!resource.apiKey}
                      title={
                        resource.apiKey
                          ? revealedKeys.includes(resource.id)
                            ? t("隐藏密钥")
                            : t("显示密钥")
                          : t("已保存的密钥不回显，重新填写时可核对")
                      }
                      onClick={() => toggleKeyReveal(resource.id)}
                    >
                      {revealedKeys.includes(resource.id) ? (
                        <EyeOffIcon width={15} height={15} />
                      ) : (
                        <EyeIcon width={15} height={15} />
                      )}
                    </button>
                  </div>
                  {resource.hasKey || resource.apiKey ? (
                    <button
                      type="button"
                      className="button ghost small"
                      onClick={() => {
                        /* 清空后没有可看的明文，顺手把这张卡片的明文态收起来。 */
                        setRevealedKeys((list) => list.filter((item) => item !== resource.id))
                        patchResource(resource.id, {
                          apiKey: '',
                          clearKey: !resource.clearKey,
                        })
                      }}
                    >
                      {resource.clearKey ? t("撤销清除") : t("清除")}
                    </button>
                  ) : null}
                </div>
              </Field>
              <div className="test-row">
                <button
                  type="button"
                  className="button ghost small"
                  onClick={() => void testResource(resource)}
                  disabled={
                    resourceTesting === resource.id ||
                    (!resource.hasKey && !resource.apiKey.trim())
                  }
                >
                  {resourceTesting === resource.id ? (
                    <i className="spinner" />
                  ) : (
                    <RefreshIcon width={15} height={15} />
                  )}
                  {resourceTesting === resource.id ? t("测试中…") : t("测试连接")}
                </button>
                <button
                  type="button"
                  className="button ghost small"
                  onClick={() => void checkResourceBalance(resource)}
                  disabled={
                    resourceBalanceTesting.includes(resource.id) ||
                    !resource.baseUrl.trim() ||
                    (!resource.hasKey && !resource.apiKey.trim())
                  }
                >
                  {resourceBalanceTesting.includes(resource.id) ? (
                    <i className="spinner" />
                  ) : (
                    <RefreshIcon width={15} height={15} />
                  )}
                  {resourceBalanceTesting.includes(resource.id) ? t("查询中…") : t("查询余额")}
                </button>
                <label className="judge-toggle">
                  <input
                    type="checkbox"
                    checked={resource.enabled}
                    onChange={(event) => {
                      const enabled = event.target.checked
                      patchResource(resource.id, { enabled })
                      if (!enabled) {
                        if (sessionModelId === resource.id) {
                          const fallback = resources.find(
                            (item) => item.id !== resource.id && item.enabled,
                          )
                          if (fallback) setSessionModelId(fallback.id)
                        }
                        if (reviewModelId === resource.id) setReviewModelId('')
                        if (observerModelId === resource.id) setObserverModelId('')
                        setEvaluationIds((list) =>
                          list.map((value) => (value === resource.id ? '' : value)),
                        )
                      }
                    }}
                  />
                  {t("启用")}
                </label>
                <button
                  type="button"
                  className="button ghost small danger"
                  onClick={() => void removeResource(resource.id)}
                  disabled={resources.length <= 1}
                >
                  {t("删除")}
                </button>
                {/* 每张卡片自己保存：只提交这一张，其余卡片不会被动到。 */}
                <button
                  type="button"
                  className="button primary small"
                  onClick={() => void saveResource(resource)}
                  disabled={savingTarget === `resource:${resource.id}`}
                >
                  {savingTarget === `resource:${resource.id}` ? <i className="spinner" /> : null}
                  {t("保存这张卡片")}
                </button>
                {resourceResults[resource.id] ? (
                  <span
                    className={`test-result${resourceResults[resource.id]!.ok ? ' ok' : ' failed'}`}
                  >
                    {resourceResults[resource.id]!.ok ? (
                      <CheckIcon width={14} height={14} />
                    ) : (
                      <XIcon width={14} height={14} />
                    )}
                    {resourceResults[resource.id]!.message}
                  </span>
                ) : null}
                {resourceBalances[resource.id] ? (
                  <span
                    className={`test-result${resourceBalances[resource.id]!.ok ? ' ok' : ' failed'}`}
                    title={
                      resourceBalances[resource.id]!.errorDetail ??
                      resourceBalances[resource.id]!.source
                    }
                  >
                    {resourceBalances[resource.id]!.ok ? (
                      <CheckIcon width={14} height={14} />
                    ) : (
                      <XIcon width={14} height={14} />
                    )}
                    {resourceBalances[resource.id]!.ok
                      ? t("余额：{v1}", {
                          v1: balanceSummary(resourceBalances[resource.id]!),
                        })
                      : balanceSummary(resourceBalances[resource.id]!)}
                  </span>
                ) : null}
              </div>
              </>
              ) : null}
            </div>
            )
          })}
        </div>

        <div className="settings-subhead">
          <strong>{t("会话、复盘与观察者")}</strong>
          <span>
            {t("会话模型用于普通对话与工具调用；复盘模型只在评审会话里使用；观察者模型只在观察者面板问答时使用。")}
          </span>
        </div>
        <div className="field-grid">
          <Field label={t("会话模型")} hint={t("普通会话、分析和工具调用使用这个资源。")}>
            <SelectMenu
              value={sessionModelId}
              options={modelSelectOptions}
              onChange={setSessionModelId}
              ariaLabel={t("会话模型")}
              maxListWidth={360}
            />
          </Field>
          <Field label={t("复盘模型")} hint={t("复盘会话使用；跟随会话模型时不需要单独配置。")}>
            <SelectMenu
              value={reviewModelId}
              options={[
                { value: '', label: t("跟随会话模型") },
                ...modelSelectOptions,
              ]}
              onChange={setReviewModelId}
              ariaLabel={t("复盘模型")}
              maxListWidth={360}
            />
          </Field>
          <Field
            label={t("观察者模型")}
            hint={t("观察者面板回答问题使用；跟随会话模型时不需要单独配置。")}
          >
            <SelectMenu
              value={observerModelId}
              options={[
                { value: '', label: t("跟随会话模型") },
                ...modelSelectOptions,
              ]}
              onChange={setObserverModelId}
              ariaLabel={t("观察者模型")}
              maxListWidth={360}
            />
          </Field>
        </div>
        <div className="settings-actions">
          <button
            type="button"
            className="button primary small"
            onClick={() => void saveSelection()}
            disabled={savingTarget === 'selection'}
          >
            {savingTarget === 'selection' ? <i className="spinner" /> : null}
            {t("保存会话、复盘与观察者")}
          </button>
        </div>

        <div className="settings-subhead">
          <strong>{t("评估模型")}</strong>
          <span>{t("推荐两个独立模型")}</span>
        </div>
        <p className="settings-note">
          {t("默认第一评估和第二评估；可增加更多，也可减少到一个。未选择时由会话模型自评，不算独立评审。")}
        </p>
        <div className="model-eval-list">
          {evaluationIds.map((id, index) => (
            <div className="model-eval-row" key={`eval-${index}`}>
              <span className="model-eval-label">
                {EVALUATION_LABELS[index] ?? t("评估模型")}
              </span>
              <SelectMenu
                className="model-eval-menu"
                value={id}
                options={[
                  { value: '', label: t("选择模型资源") },
                  ...modelSelectOptions.map((option) => ({
                    ...option,
                    disabled: option.disabled || evaluationIds.includes(option.value),
                  })),
                ]}
                onChange={(value) => setEvaluationAt(index, value)}
                ariaLabel={EVALUATION_LABELS[index] ?? t("评估模型")}
                maxListWidth={360}
              />
              <button
                type="button"
                className="button ghost small"
                onClick={() => removeEvaluation(index)}
                disabled={evaluationIds.length <= 1}
              >
                {t("移除")}
              </button>
            </div>
          ))}
        </div>
        <div className="settings-actions">
          <button
            type="button"
            className="button ghost small"
            onClick={addEvaluation}
            disabled={evaluationIds.length >= MAX_EVALUATION_MODELS}
          >
            {t("添加评估模型")}
          </button>
          <button
            type="button"
            className="button primary small"
            onClick={() => void saveEvaluation()}
            disabled={savingTarget === 'evaluation'}
          >
            {savingTarget === 'evaluation' ? <i className="spinner" /> : null}
            {t("保存评估模型")}
          </button>
        </div>
      </section>

      <BillingPanel
        hasKey={effectiveHasKey}
        model={sessionModel || settings.model}
        autoRefresh={sessionResource?.autoRefreshBalance !== false}
      />
    </div>
  )
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  USER_PROFILE_FACT_MAX_CHARS,
  USER_PROFILE_INJECT_LIMIT,
  USER_PROFILE_KINDS,
  formatUsageLine,
  type UserProfile,
  type UserProfileKind,
} from '../../../shared/user-profile'
import { BrainIcon, PlusIcon, SparkIcon, TrashIcon } from '../icons'
import { formatNumber, formatRelative } from '../ui'
import { t } from '../i18n'

/**
 * 每一种偏好在界面上的说法，以及它在提示词里起什么作用。
 *
 * 顺序与 `USER_PROFILE_KINDS` 一致：边界与语言最影响回答，目标最不急。这里只
 * 负责让人看懂，不改注入顺序——那份顺序在 shared/user-profile.ts 里。
 */
const KIND_LABELS: Record<UserProfileKind, string> = {
  boundary: t("边界"),
  language: t("语言"),
  identity: t("称呼"),
  style: t("风格"),
  workflow: t("习惯"),
  stack: t("工具栈"),
  goal: t("目标"),
}

const KIND_HINTS: Record<UserProfileKind, string> = {
  boundary: t("长期禁止或必须遵守的事"),
  language: t("回答用什么语言"),
  identity: t("怎么称呼你、你做什么"),
  style: t("篇幅与语气"),
  workflow: t("做事顺序与习惯"),
  stack: t("常用的工具与平台"),
  goal: t("长期在推进的事"),
}

const SOURCE_LABELS: Record<'stated' | 'agent' | 'manual', string> = {
  stated: t("你原话"),
  agent: t("Pilot 记录"),
  manual: t("你写入"),
}

/**
 * 「用户画像」页：跨工作区、跨会话跟着人走的长期偏好。
 *
 * 与「项目记忆」的分界要在这里说清，否则两张表看起来在记同一件事：记忆记的是
 * 这个仓库里什么是真的（随工作区走），画像记的是这个人习惯怎么被回应（存在
 * userData，换仓库也保留）。所以这一页没有工作区选择器。
 */
export function UserProfilePanel({ revision }: { revision: number }) {
  const [profile, setProfile] = useState<UserProfile | null>(null)
  const [kind, setKind] = useState<UserProfileKind>('style')
  const [content, setContent] = useState('')
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [filter, setFilter] = useState<UserProfileKind | 'all'>('all')
  const [error, setError] = useState('')
  // 画像还没读回来时不能把它当成「已关闭」显示：那样开关看着是关的、点了也没
  // 反应（按钮此时 disabled），用户会以为开关坏了。加载失败同理，单独说清楚。
  const [loading, setLoading] = useState(true)
  // 连点时只认第一次：每次 toggle 都基于当前 profile.enabled 计算目标值，两次
  // 并发会算出同一个目标值、只翻转一次，看起来像「点了没反应」。
  const toggling = useRef(false)

  const load = useCallback(async () => {
    try {
      setProfile(await window.pilot.getUserProfile())
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, revision])

  const facts = profile?.facts ?? []
  const counts = useMemo(() => {
    const acc: Partial<Record<UserProfileKind, number>> = {}
    for (const fact of facts) acc[fact.kind] = (acc[fact.kind] ?? 0) + 1
    return acc
  }, [facts])
  // 注入顺序（类别优先级 → 命中次数 → 新旧）在 shared 层已经排好，界面按同一
  // 顺序显示，看见的顺序就是模型读到的顺序；只在筛选「全部」时如此。
  const visible = filter === 'all' ? facts : facts.filter((fact) => fact.kind === filter)
  const usageLine = profile ? formatUsageLine(profile.usage) : ''

  const toggle = async () => {
    if (!profile || toggling.current) return
    toggling.current = true
    try {
      setProfile(await window.pilot.setUserProfileEnabled(!profile.enabled))
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      toggling.current = false
    }
  }

  const add = async () => {
    const text = content.trim()
    if (!text || saving) return
    setSaving(true)
    try {
      setProfile(await window.pilot.addUserProfileFact({ kind, content: text }))
      setContent('')
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (id: string) => {
    if (!window.confirm(t("删除这条画像？Pilot 之后不会再据此调整回答。"))) return
    setBusyId(id)
    try {
      setProfile(await window.pilot.removeUserProfileFact(id))
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusyId(null)
    }
  }

  const clearAll = async () => {
    if (!window.confirm(t("清空全部画像条目？使用统计会保留。"))) return
    try {
      setProfile(await window.pilot.clearUserProfileFacts())
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  return (
    <div className="user-profile unified-section-body">
      {/* 这一节只在设置弹窗里出现：标题用 `settings-section-head` 那套（与工作区、运行参数同高），
          不再用左下角整页的 `page-head`——嵌进弹窗后 27px 的 h1 会比索引里的分组还大，
          而且 `.page` 自带 30px 内边距会让正文比相邻子页多缩进一层。 */}
      <div className="settings-section-head">
        <div>
          <h3>
            <BrainIcon width={13} height={13} />
            {t("用户画像")}
          </h3>
          <p>
            {t("记的是「你习惯怎么被回应」：换工作区、换会话都保留，并按优先级挑一部分放进每次运行的系统提示。这个仓库里的事请写进项目记忆。")}
          </p>
        </div>
        <div className="stat-strip">
          <div className="stat">
            <strong>{facts.length}</strong>
            <span>{t("偏好条目")}</span>
          </div>
          <div className="stat">
            <strong>{profile ? formatNumber(profile.usage.runs) : '—'}</strong>
            <span>{t("累计运行")}</span>
          </div>
          <div className="stat">
            <strong>{profile ? Object.keys(profile.usage.workspaces).length : '—'}</strong>
            <span>{t("用过的工作区")}</span>
          </div>
        </div>
      </div>

      <div className="memory-layout">
        <div className="memory-main">
          <button
            type="button"
            className={`toggle-row${profile?.enabled ? ' is-on' : ''}`}
            onClick={() => void toggle()}
            disabled={!profile}
          >
            <div className="toggle-text">
              <span>{t("启用用户画像")}</span>
              <small>
                {profile
                  ? profile.enabled
                    ? t("每轮从你的原话里抽取长期偏好，最多注入 {v1} 条。", {
                        v1: USER_PROFILE_INJECT_LIMIT,
                      })
                    : t("已关闭：不再学习、不再注入，已有条目保留。")
                  : loading
                    ? t("正在读取你的画像…")
                    : t("画像暂时读不出来，见下方提示；已有条目不会丢。")}
              </small>
            </div>
            <span className="toggle-switch" aria-hidden="true">
              <i />
            </span>
          </button>

          <div className="memory-add" style={{ marginTop: 12 }}>
            <div className="memory-filters">
              {USER_PROFILE_KINDS.map((each) => (
                <button
                  key={each}
                  type="button"
                  className={`chip-button${kind === each ? ' active' : ''}`}
                  onClick={() => setKind(each)}
                  title={KIND_HINTS[each]}
                >
                  {KIND_LABELS[each]}
                </button>
              ))}
            </div>
            <textarea
              className="memory-input"
              value={content}
              rows={3}
              maxLength={USER_PROFILE_FACT_MAX_CHARS}
              placeholder={t("用一句话写下你的长期偏好，例如：结论先说，不要先铺陈过程。")}
              onChange={(event) => setContent(event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault()
                  void add()
                }
              }}
            />
            <div className="memory-add-footer">
              <span>
                {t("这一条会归入「{v1}」· 最多 {v2} 字 · 写具体的做法，不写密钥与密码", {
                  v1: KIND_LABELS[kind],
                  v2: USER_PROFILE_FACT_MAX_CHARS,
                })}
              </span>
              <button
                type="button"
                className="button primary"
                onClick={() => void add()}
                disabled={!content.trim() || saving}
              >
                {saving ? <i className="spinner" /> : <PlusIcon width={15} height={15} />}
                {t("加入画像")}
              </button>
            </div>
          </div>

          {error ? <div className="unified-error" role="alert">{error}</div> : null}

          {facts.length === 0 ? (
            <div className="empty-panel">
              <BrainIcon width={30} height={30} />
              <strong>{t("还没有画像条目")}</strong>
              <span>
                {t("你只要在对话里说「以后都用中文回答」「结论先说」，Pilot 就会记下来；也可以在上面的输入框里直接写一条。")}
              </span>
            </div>
          ) : (
            <>
              <div className="memory-filters">
                <button
                  type="button"
                  className={`chip-button${filter === 'all' ? ' active' : ''}`}
                  onClick={() => setFilter('all')}
                >
                  {t("全部")}
                  {facts.length}
                </button>
                {USER_PROFILE_KINDS.filter((each) => counts[each]).map((each) => (
                  <button
                    key={each}
                    type="button"
                    className={`chip-button${filter === each ? ' active' : ''}`}
                    onClick={() => setFilter(each)}
                  >
                    {KIND_LABELS[each]}
                    {counts[each]}
                  </button>
                ))}
              </div>
              <p className="memory-budget-hint">
                {t("每次运行按类别与「说过几次」排序注入最多 {v1} 条，整段不超过 {v2} 字符；磁盘最多留 {v3} 条。", {
                  v1: USER_PROFILE_INJECT_LIMIT,
                  v2: 1400,
                  v3: 60,
                })}
              </p>
              <div className="memory-list">
                {visible.map((fact) => (
                  <article key={fact.id} className="memory-card">
                    <div className="memory-card-head">
                      <span className={`source-chip source-${fact.source === 'agent' ? 'agent' : 'user'}`}>
                        {SOURCE_LABELS[fact.source]}
                      </span>
                      <span className="source-chip memory-category-chip">{KIND_LABELS[fact.kind]}</span>
                      {fact.hits > 1 ? (
                        <span className="memory-strength">
                          {t("说过 {v1} 次", { v1: fact.hits })}
                        </span>
                      ) : null}
                      <span className="memory-time">{formatRelative(fact.updatedAt)}</span>
                      <button
                        type="button"
                        className="icon-button danger memory-delete"
                        title={t("删除这条画像")}
                        disabled={busyId === fact.id}
                        onClick={() => void remove(fact.id)}
                      >
                        {busyId === fact.id ? (
                          <i className="spinner small" />
                        ) : (
                          <TrashIcon width={13} height={13} />
                        )}
                      </button>
                    </div>
                    <p>{fact.content}</p>
                    {fact.evidence ? (
                      <p className="memory-evidence">{t("来自：{v1}", { v1: fact.evidence })}</p>
                    ) : null}
                  </article>
                ))}
              </div>
              <div className="memory-list-foot">
                <button type="button" className="button ghost" onClick={() => void clearAll()}>
                  {t("清空全部条目")}
                </button>
              </div>
            </>
          )}
        </div>

        <aside className="memory-aside">
          <div className="aside-card">
            <h3 className="unified-subhead">{t("本机使用习惯")}</h3>
            {usageLine ? (
              <p className="aside-muted">{usageLine}</p>
            ) : (
              <p className="aside-muted">{t("还没有足够的运行记录。跑几轮之后这里会显示统计。")}</p>
            )}
            <p className="aside-muted">
              {t("统计只用来判断该用哪种语言、回答多长，不作为指令注入。")}
            </p>
          </div>

          <div className="aside-card subtle">
            <h3 className="unified-subhead">{t("画像如何生效")}</h3>
            <ol className="aside-steps">
              <li>
                <span>01</span>
                {t("每轮开始前，从你的原话里抽出长期偏好；「以后都…」这类说法优先。")}
              </li>
              <li>
                <span>02</span>
                {t("同一偏好被反复表达会累加次数，注入时排在前面。")}
              </li>
              <li>
                <span>03</span>
                {t("按类别与次数排序，最多挑 {v1} 条写进系统提示。", {
                  v1: USER_PROFILE_INJECT_LIMIT,
                })}
              </li>
              <li>
                <span>04</span>
                {t("模型也能主动补充：它认为某条属于「这个人」而不是「这个项目」时会自己记录。")}
              </li>
            </ol>
          </div>

          <div className="aside-tip">
            <SparkIcon width={12} height={12} />
            {t("提示：画像越具体越有用。「短一点」不如「结论先说，过程折叠」；笼统的条目既占预算又难生效。")}
          </div>
        </aside>
      </div>
    </div>
  )
}

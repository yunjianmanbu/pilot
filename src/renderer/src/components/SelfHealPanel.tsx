import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  SELF_HEAL_STATUS_TEXT,
  healOutcomeStats,
  type SelfHealRecord,
} from '../../../shared/self-heal'
import { t } from '../i18n'

/**
 * 「自愈记录」页签。
 *
 * 一次运行失败后，主进程会先做规则诊断并**等用户确认**；确认后才开一个普通的
 * 修复会话来改代码、重跑验证。这个页签做两件事：
 *
 * 1. 让人随时回看「哪一轮失败、当时怎么判、修没修好」。它同时是自动优化
 *    的素材来源（见 `healSignalText`）。
 * 2. 它是唯一的确认入口。失败那一刻不弹模态框（只往铃铛里投一条可跳转的
 *    通知），提案在这里等：待确认的可以确认或忽略，修好的可以直接跳去那个
 *    修复会话看结论。
 *
 * 面板只读记录、只调确认/忽略两个动作，自己不碰源码。
 */
export function SelfHealPanel({
  onOpenSession,
  onError,
}: {
  onOpenSession: (sessionId: string) => void
  onError: (message: string) => void
}) {
  const [records, setRecords] = useState<SelfHealRecord[]>([])
  const [busy, setBusy] = useState('')
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    try {
      setRecords(await window.pilot.selfHealRecords())
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }, [onError])

  useEffect(() => {
    void load()
    // 提案与状态变化都从主进程推过来：面板开着时不需要用户手动刷新。
    return window.pilot.onEvent((event) => {
      if (event.type === 'self-heal.proposed' || event.type === 'self-heal.changed') void load()
    })
  }, [load])

  const act = async (id: string, action: 'confirm' | 'decline') => {
    setBusy(`${action}:${id}`)
    try {
      const record =
        action === 'confirm'
          ? await window.pilot.confirmSelfHeal(id)
          : await window.pilot.declineSelfHeal(id)
      await load()
      if (action === 'confirm' && record?.healSessionId) onOpenSession(record.healSessionId)
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy('')
    }
  }

  const clear = async () => {
    setBusy('clear')
    try {
      await window.pilot.clearSelfHealRecords()
      await load()
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy('')
    }
  }

  const pending = records.filter((record) => record.status === 'pending').length
  // 闭环指标只算已收卷的（healed + failed）：没有收卷时 successRate 是 null，
  // 面板就不写成功率，不用 0% 冒充「一条都没修好」。
  const stats = useMemo(() => healOutcomeStats(records), [records])
  const repeat = stats.repeats[0]

  return (
    <div className="page panel-page self-heal-page">
      <div className="page-head">
        <div>
          <div className="page-eyebrow">{t("自愈")}</div>
          <h1>{t("自愈记录")}</h1>
          <p>
            {t(
              "运行失败后 Pilot 先做诊断，等你点确认才开修复会话去改代码并重跑；每次尝试都记在这里，也可以作为自动优化的素材。",
            )}
          </p>
        </div>
        <div className="section-actions">
          <button type="button" className="button ghost small" onClick={() => void load()}>
            {t("刷新")}
          </button>
          {records.length > 0 ? (
            <button
              type="button"
              className="button ghost small"
              onClick={() => void clear()}
              disabled={busy !== ''}
            >
              {busy === 'clear' ? <i className="spinner" /> : null}
              {t("清空记录")}
            </button>
          ) : null}
        </div>
      </div>

      <section className="evolution-section">
        <div className="evolution-section-head">
          <div>
            <h2>{t("最近自愈")}</h2>
            <p>
              {pending > 0
                ? t("有 {v1} 条提案在等你确认。", { v1: pending })
                : t("最多保留 30 条；同一句错误 10 分钟内不重复打扰。")}
            </p>
            {records.length > 0 ? (
              <p className="settings-note self-heal-stats">
                {t("共 {v1} 条：待确认 {v2}、已修好 {v3}、没修好 {v4}、已忽略 {v5}。", {
                  v1: stats.total,
                  v2: stats.pending,
                  v3: stats.healed,
                  v4: stats.failed,
                  v5: stats.declined,
                })}
                {stats.successRate === null
                  ? null
                  : ` ${t("修复成功率 {v1}%。", { v1: stats.successRate })}`}
                {repeat
                  ? ` ${t("同一个失败出现了 {v1} 次：{v2}", { v1: repeat.count, v2: repeat.error })}`
                  : null}
              </p>
            ) : null}
          </div>
        </div>

        {loading ? (
          <p className="settings-note">
            <i className="spinner" /> {t("正在读取…")}
          </p>
        ) : records.length === 0 ? (
          <p className="settings-note">
            {t("还没有自愈记录。运行失败并且判定可修时，这里会出现提案。")}
          </p>
        ) : (
          <ul className="self-heal-list">
            {records.map((record) => (
              <li className="self-heal-item" key={record.id}>
                <div className="self-heal-item-head">
                  <span className={`self-heal-badge ${record.status}`}>
                    {SELF_HEAL_STATUS_TEXT[record.status]}
                  </span>
                  <span className="self-heal-kind">{record.kind}</span>
                  <span className="self-heal-time">
                    {new Date(record.at).toLocaleString()}
                  </span>
                  <span className="self-heal-workspace" title={record.workspacePath}>
                    {record.workspace}
                  </span>
                </div>
                <p className="self-heal-error">{record.error || t("（没有错误信息）")}</p>
                {record.diagnose ? <p className="self-heal-diagnose">{record.diagnose}</p> : null}
                {record.files.length > 0 ? (
                  <p className="settings-note">
                    {t("建议先看：{v1}", { v1: record.files.join("、") })}
                  </p>
                ) : null}
                {record.evidence.length > 0 ? (
                  <ul className="self-heal-evidence">
                    {record.evidence.map((item, index) => (
                      <li key={`${record.id}-${index}`}>{item}</li>
                    ))}
                  </ul>
                ) : null}
                {record.outcome ? (
                  <p className="self-heal-outcome">
                    {t("结论：{v1}", { v1: record.outcome })}
                  </p>
                ) : null}
                <div className="self-heal-actions">
                  <span className="self-heal-attempts">
                    {t("已尝试 {v1} 次", { v1: record.attempts })}
                  </span>
                  {record.status === 'pending' ? (
                    <>
                      <button
                        type="button"
                        className="button primary small"
                        onClick={() => void act(record.id, 'confirm')}
                        disabled={busy !== ''}
                      >
                        {busy === `confirm:${record.id}` ? <i className="spinner" /> : null}
                        {t("开始修复")}
                      </button>
                      <button
                        type="button"
                        className="button ghost small"
                        onClick={() => void act(record.id, 'decline')}
                        disabled={busy !== ''}
                      >
                        {busy === `decline:${record.id}` ? <i className="spinner" /> : null}
                        {t("忽略")}
                      </button>
                    </>
                  ) : null}
                  {record.healSessionId ? (
                    <button
                      type="button"
                      className="button ghost small"
                      onClick={() => onOpenSession(record.healSessionId!)}
                    >
                      {t("打开修复会话")}
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

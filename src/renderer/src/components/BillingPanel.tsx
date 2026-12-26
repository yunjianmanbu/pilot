import { useEffect, useState } from 'react'
import {
  PRICE_UPDATED_AT,
  USD_CNY_RATE,
  costCurrencyFor,
  formatCostAmount,
  priceForModel,
} from '../../../shared/billing'
import type {
  ModelBalanceState,
  ModelBalanceError,
  ModelBillingReport,
  ModelQuotaWindow,
} from '../../../shared/types'
import { RefreshIcon } from '../icons'
import { getLocale, t } from '../i18n'

export function balanceErrorText(balance: ModelBalanceState): string {
  const codes: Record<ModelBalanceError, string> = {
    'missing-key': t("未配置 API Key，无法读取余额。"),
    unauthorized: t("服务商拒绝了该 Key（401），余额无法读取。"),
    unsupported: t("该服务商或端点不支持余额查询。"),
    network: t("网络错误：{v1}", { v1: balance.errorDetail ?? '' }),
    'invalid-response': t("余额返回的格式无法识别。"),
    error: t("余额查询失败：{v1}", { v1: balance.errorDetail ?? '' }),
  }
  return balance.error ? codes[balance.error] : codes.error
}

function formatTokens(value: number): string {
  return value.toLocaleString()
}

function formatWhen(iso: string): string {
  if (!iso) return ''
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  return at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

const CURRENCY_SYMBOL: Record<string, string> = { CNY: '¥', USD: '$' }

export function balanceAmount(value: string, currency: string): string {
  const symbol = CURRENCY_SYMBOL[currency.toUpperCase()] ?? `${currency} `
  const numeric = Number(value)
  if (!value) return '—'
  if (!Number.isFinite(numeric)) return `${symbol}${value}`
  return `${symbol}${numeric.toFixed(2)}`
}

/** The window name as people say it: rolling five hours or the weekly cap. */
export function planWindowName(window: ModelQuotaWindow['window']): string {
  return window === 'five_hour' ? t("5 小时") : t("每周")
}

/** Share of the window still available, 0–100, rounded to a whole percent. */
export function planRemainingPercent(usedPercent: number): number {
  const used = Number.isFinite(usedPercent) ? usedPercent : 0
  return Math.max(0, Math.min(100, 100 - Math.round(used)))
}

/** "5 小时剩余 100%" or "每周已用完" for one plan window. */
export function planWindowSummary(window: ModelQuotaWindow): string {
  const name = planWindowName(window.window)
  const remaining = planRemainingPercent(window.usedPercent)
  return remaining > 0
    ? t("{v1}剩余 {v2}%", { v1: name, v2: remaining })
    : t("{v1}已用完", { v1: name })
}

function durationText(ms: number): string {
  const totalMinutes = Math.max(1, Math.ceil(ms / 60_000))
  if (totalMinutes < 60) return t("{v1} 分钟", { v1: totalMinutes })
  const hours = Math.floor(totalMinutes / 60)
  if (hours < 24) {
    const minutes = totalMinutes % 60
    return minutes > 0
      ? t("{v1} 小时 {v2} 分钟", { v1: hours, v2: minutes })
      : t("{v1} 小时", { v1: hours })
  }
  const days = Math.floor(hours / 24)
  const rest = hours % 24
  return rest > 0
    ? t("{v1} 天 {v2} 小时", { v1: days, v2: rest })
    : t("{v1} 天", { v1: days })
}

/** How long until a plan window resets, when the provider reported a time. */
export function planResetText(window: ModelQuotaWindow, now = Date.now()): string {
  if (!window.resetsAt) return ''
  const at = new Date(window.resetsAt).getTime()
  if (!Number.isFinite(at)) return ''
  const ms = at - now
  if (ms <= 0) return t("即将重置")
  return t("{v1}后重置", { v1: durationText(ms) })
}

/** One-line balance for a compact row; falls back to the translated error. */
export function balanceSummary(balance: ModelBalanceState): string {
  if (balance.ok && balance.plan && balance.plan.windows.length > 0) {
    return balance.plan.windows.map((window) => planWindowSummary(window)).join(' · ')
  }
  if (!balance.ok || balance.entries.length === 0) {
    const base = balanceErrorText(balance)
    // An unsupported provider carries the actionable explanation (for example
    // the DashScope console / BSS route). Keep it visible instead of hiding it
    // in a tooltip only.
    if (balance.error === 'unsupported' && balance.errorDetail) {
      return `${base} ${balance.errorDetail}`.slice(0, 240)
    }
    return base
  }
  return balance.entries
    .map((entry) => balanceAmount(entry.totalBalance, entry.currency))
    .join(' · ')
}

/**
 * 折叠行内的一句余额状态：成功用摘要，失败只给原因本身，不带服务商返回的长解释
 * （完整解释留在行的 title 悬停里），免得一句报错把整张卡片的标题行撑开。
 */
export function balanceRowText(balance: ModelBalanceState): string {
  if (balance.ok) return balanceSummary(balance)
  if (balance.error === 'unsupported') return t("不支持余额查询")
  if (balance.error === 'network') return t("网络错误")
  if (balance.error === 'error') return t("余额查询失败")
  return balanceErrorText(balance)
}

/**
 * Provider balance for the saved key plus a local cost estimate.
 *
 * The balance is authoritative (the provider answers it); the cost is an
 * estimate over the token counts Pilot recorded in `RunRecord`s, because the
 * provider exposes no per-key spend endpoint. The label says so explicitly.
 */
export function BillingPanel({
  hasKey,
  model,
  hidden,
  autoRefresh = true,
  onToggleAutoRefresh,
}: {
  hasKey: boolean
  model: string
  /** The settings sheet shows one group at a time; this card belongs to models. */
  hidden?: boolean
  /** 自动刷新余额：关闭后进入页面不查询，只保留手动刷新按钮。 */
  autoRefresh?: boolean
  onToggleAutoRefresh?: (next: boolean) => void
}) {
  const [report, setReport] = useState<ModelBillingReport | null>(null)
  const [loading, setLoading] = useState(autoRefresh)
  const [error, setError] = useState('')

  // Pricing is quoted in USD; Chinese shows it in RMB, English in USD.
  const currency = costCurrencyFor(getLocale())

  const load = async (refresh: boolean) => {
    setLoading(true)
    setError('')
    try {
      setReport(await window.pilot.modelBilling(refresh))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    // 进入模型页就刷新一次余额：缓存的余额可能是很久以前的，用户打开这页
    // 就是想看当前还剩多少。页面每次切进来都会重新挂载，所以这里只跑一次。
    // 自动刷新余额关闭时不主动查，头部的手动刷新按钮仍可用。
    if (autoRefresh) void load(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const usage = report?.usage
  const balance = report?.balance

  return (
    <section className="settings-section" hidden={hidden}>
      <div className="settings-section-head">
        <div>
          <h3>{t("余额与费用")}</h3>
          <p>
            {t("余额来自当前 API Key 所属账户；费用按本机记录的 token 用量估算，仅供参考。")}
          </p>
        </div>
        <div className="runtime-log-actions">
          {onToggleAutoRefresh ? (
            <button
              type="button"
              className={`button ghost small${autoRefresh ? ' is-active' : ''}`}
              aria-pressed={autoRefresh}
              title={t("进入模型页时自动查询余额；关闭后只保留手动刷新。")}
              onClick={() => onToggleAutoRefresh(!autoRefresh)}
            >
              {autoRefresh ? t("自动刷新余额：开") : t("自动刷新余额：关")}
            </button>
          ) : null}
          <button
            type="button"
            className="button ghost small"
            onClick={() => void load(true)}
            disabled={loading}
          >
            {loading ? <i className="spinner" /> : <RefreshIcon width={14} height={14} />}
            {loading ? t("读取中…") : t("刷新")}
          </button>
        </div>
      </div>

      <div className="billing-grid">
        <div className="billing-card">
          <span className="billing-label">
            {balance?.ok && balance.plan && balance.plan.windows.length > 0
              ? t("套餐额度")
              : t("可用余额")}
          </span>
          {!report ? (
            <strong className="billing-value">—</strong>
          ) : balance && balance.ok && balance.plan && balance.plan.windows.length > 0 ? (
            <>
              {balance.plan.windows.map((window) => (
                <div className="billing-plan-window" key={window.window}>
                  <strong className="billing-value">{planWindowSummary(window)}</strong>
                  {planResetText(window) ? (
                    <span className="billing-note">{planResetText(window)}</span>
                  ) : null}
                </div>
              ))}
              {balance.available ? null : (
                <span className="billing-warn">{t("额度已用完，服务商会拒绝新的请求。")}</span>
              )}
            </>
          ) : balance && balance.ok && balance.entries.length > 0 ? (
            <>
              <strong className="billing-value">
                {balanceAmount(balance.entries[0]!.totalBalance, balance.entries[0]!.currency)}
              </strong>
              <span className="billing-note">
                {t("赠送 {v1} · 充值 {v2}", {
                  v1: balanceAmount(balance.entries[0]!.grantedBalance, balance.entries[0]!.currency),
                  v2: balanceAmount(
                    balance.entries[0]!.toppedUpBalance,
                    balance.entries[0]!.currency,
                  ),
                })}
              </span>
              {balance.entries.length > 1 ? (
                <span className="billing-note">
                  {balance.entries
                    .slice(1)
                    .map((entry) => balanceAmount(entry.totalBalance, entry.currency))
                    .join(' · ')}
                </span>
              ) : null}
              {balance.available ? null : (
                <span className="billing-warn">{t("余额不足，服务商会拒绝新的请求。")}</span>
              )}
            </>
          ) : (
            <span className="billing-warn">
              {error
                ? t("读取失败：{v1}", { v1: error })
                : balance
                  ? balanceErrorText(balance)
                  : t("尚未读取。")}
            </span>
          )}
          {balance?.ok ? (
            <span className="billing-note">
              {t("更新于 {v1} · {v2}", {
                v1: formatWhen(balance.fetchedAt),
                v2: balance.source,
              })}
            </span>
          ) : null}
        </div>

        <div className="billing-card">
          <span className="billing-label">{t("本机估算费用")}</span>
          <strong className="billing-value">
            {formatCostAmount(usage?.estimatedCostUsd ?? null, currency)}
          </strong>
          {usage && usage.runs > 0 ? (
            <>
              <span className="billing-note">
                {t("{v1} 次运行 · 输入 {v2} · 输出 {v3} tokens", {
                  v1: usage.runs,
                  v2: formatTokens(usage.promptTokens),
                  v3: formatTokens(usage.completionTokens),
                })}
              </span>
              {usage.cacheHitTokens > 0 ? (
                <span className="billing-note">
                  {t("其中缓存命中 {v1} tokens，按更低价计算。", {
                    v1: formatTokens(usage.cacheHitTokens),
                  })}
                </span>
              ) : null}
              {usage.unpricedModels.length > 0 ? (
                <span className="billing-warn">
                  {t("{v1} 没有价格表，未计入估算。", {
                    v1: usage.unpricedModels.map((name) => name || t("未记录模型")).join('、'),
                  })}
                </span>
              ) : null}
            </>
          ) : (
            <span className="billing-note">{t("本机还没有运行记录。")}</span>
          )}
        </div>
      </div>

      {usage && usage.rows.length > 1 ? (
        <div className="billing-table">
          {usage.rows.map((row) => (
            <div className="billing-row" key={row.model || '__unknown__'}>
              <span className="billing-row-model">{row.model || t("未记录模型")}</span>
              <span className="billing-row-tokens">
                {formatTokens(row.promptTokens + row.completionTokens)} tokens
              </span>
              <span className="billing-row-cost">{formatCostAmount(row.estimatedCostUsd, currency)}</span>
            </div>
          ))}
        </div>
      ) : null}

      <p className="billing-foot">
        {priceForModel(model)
          ? t("单价取自 DeepSeek 定价页（高峰价，非高峰按半价折算，更新于 {v1}）。当前模型", {
              v1: PRICE_UPDATED_AT,
            })
          : t("这个模型还没有收录单价，只统计 token 用量。当前模型")}{' '}
        <code>{model || t("未知")}</code>
      </p>
      {currency === 'CNY' ? (
        <p className="billing-foot">
          {t("费用按 1 美元 ≈ {v1} 元折算成人民币显示。", { v1: USD_CNY_RATE })}
        </p>
      ) : null}
      {hasKey ? null : <p className="billing-foot">{t("配置 API Key 后才能读取余额。")}</p>}
    </section>
  )
}

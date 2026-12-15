import { useCallback, useEffect, useState } from 'react'
import type {
  EvolutionCycle,
  EvolutionPolicyVersion,
  PersonalContribution,
  PersonalEvolutionState,
  PersonalUpgradePlan,
  PersonalUpgradeReport,
  PersonalUpgradeResult,
  PersonalVersion,
  PersonalVersionInput,
  ProfileBenchmarkReport,
  ProfileVersion,
  ReviewProfileResult,
  WorkspaceDetail,
  WorkspaceSummary,
} from '../../../shared/types'

import { DEFAULT_EVOLUTION_POLICY } from '../../../shared/evolution'
import { ProfileDecision } from './ProfileDecision'
import {
  ArrowUpRightIcon,
  CheckIcon,
  DownloadIcon,
  FilesIcon,
  HistoryIcon,
  InfoIcon,
  RefreshIcon,
  SparkIcon,
  TerminalIcon,
  TrashIcon,
  UsersIcon,
} from '../icons'
import { formatRelative } from '../ui'
import { t } from '../i18n'
import {
  HISTORY_PREVIEW,
  changeSummary,
  contributionStatusLabel,
  cycleTone,
  isReady,
  needsChinese,
  scoreTone,
  sourceLabel,
} from './evolution/shared'
import { CycleTimeline, EvidenceGrid, ProfileCard, RunsTable } from './evolution/cards'

export { BenchmarkCard } from './evolution/cards'

export function EvolutionPanel({
  workspace,
  detail,
  hasKey,
  autoEvolve,
  onToggleAutoEvolve,
  onRunEvolution,
  onImproveEvolution,
  onRollbackEvolutionPolicy,
  onClearHistory,
  onPropose,
  onReview,
  onBenchmark,
  onActivate,
  onRollback,
  onDelete,
  onPromote,
  onSynthesizeGlobal,
  onLocalize,
  onExplainProfile,
  onBenchmarkGlobal,
  onReviewGlobal,
  onActivateGlobal,
  onRollbackGlobal,
  onDeleteGlobal,
  onOpenSelfSource,
  onChatSelfSource,
  onLoadPersonal,
  onSavePersonalVersion,
  onRestorePersonalVersion,
  onSubmitPersonalVersion,
  onRevealPersonalContribution,
  onAskBuild,
  onPreparePersonalUpgrade,
  onApplyPersonalUpgrade,
  onValidatePersonalUpgrade,
  onRollbackPersonalUpgrade,
  onAskResolveUpgrade,
  onAskFixUpgrade,
  onError,
  onOpenSettings,
}: {
  workspace: WorkspaceSummary | null
  detail: WorkspaceDetail | null
  hasKey: boolean
  autoEvolve: boolean
  onToggleAutoEvolve: (value: boolean) => Promise<void>
  onRunEvolution: () => Promise<EvolutionCycle>
  onImproveEvolution: () => Promise<EvolutionPolicyVersion | null>
  onRollbackEvolutionPolicy: () => Promise<EvolutionPolicyVersion | null>
  /** Remove every stored evolution record; the active policy version survives. */
  onClearHistory: () => Promise<void>
  onPropose: () => Promise<void>
  onReview: (profileId: string) => Promise<ReviewProfileResult>
  onBenchmark: (profileId: string) => Promise<ProfileBenchmarkReport>
  onActivate: (profileId: string, force?: boolean) => Promise<void>
  onRollback: () => Promise<void>
  onDelete: (profileId: string) => Promise<void>
  onPromote: (profileId: string) => Promise<ProfileVersion>
  /** Merge the active profiles of every workspace into one global draft; never activates it. */
  onSynthesizeGlobal: () => Promise<ProfileVersion>
  onLocalize: (profileId: string, scope: 'workspace' | 'global') => Promise<ProfileVersion>
  onExplainProfile: (profileId: string, scope: 'workspace' | 'global') => Promise<ProfileVersion>
  onBenchmarkGlobal: (profileId: string) => Promise<ProfileBenchmarkReport>
  onReviewGlobal: (profileId: string) => Promise<ReviewProfileResult>
  onActivateGlobal: (profileId: string, force?: boolean) => Promise<void>
  onRollbackGlobal: () => Promise<void>
  onDeleteGlobal: (profileId: string) => Promise<void>
  onOpenSelfSource: () => Promise<void>
  onChatSelfSource: () => Promise<void>
  onLoadPersonal: () => Promise<PersonalEvolutionState>
  onSavePersonalVersion: (input: PersonalVersionInput) => Promise<PersonalVersion>
  onRestorePersonalVersion: (versionId: string) => Promise<void>
  onSubmitPersonalVersion: (versionId: string, note: string) => Promise<PersonalContribution>
  onRevealPersonalContribution: (contributionId: string) => Promise<void>
  onAskBuild: (sourcePath: string) => Promise<void>
  onPreparePersonalUpgrade: () => Promise<PersonalUpgradePlan>
  onApplyPersonalUpgrade: () => Promise<PersonalUpgradeResult>
  onValidatePersonalUpgrade: () => Promise<PersonalUpgradeReport>
  onRollbackPersonalUpgrade: () => Promise<void>
  onAskResolveUpgrade: (
    sourcePath: string,
    conflicts: string[],
    toVersion: string,
    officialCopyPath?: string,
  ) => Promise<void>
  onAskFixUpgrade: (
    sourcePath: string,
    details: string,
    toVersion: string,
  ) => Promise<void>
  onError: (message: string) => void
  /** Jump to the settings section that configures independent reviewer models. */
  onOpenSettings?: () => void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [showAllCycles, setShowAllCycles] = useState(false)
  const profiles = detail?.profiles ?? []
  const active = detail?.activeProfile ?? null
  // The ruler the benchmark currently measures against; a stored comparison
  // from any other revision is stale evidence, not a tie.
  const benchmarkSuiteVersion = detail?.evolution.benchmarkSuiteVersion
  const drafts = profiles.filter((profile) => profile.status === 'draft')
  const retired = profiles.filter((profile) => profile.status === 'retired')
  const globalProfiles = detail?.globalProfiles ?? []
  const activeGlobal = detail?.activeGlobalProfile ?? null
  const globalDrafts = globalProfiles.filter((profile) => profile.status === 'draft')
  const globalRetired = globalProfiles.filter((profile) => profile.status === 'retired')
  /**
   * The version the active profile replaced, so the active card can say what
   * changed for the user, not just what rules are in force.
   */
  const previousProfile = active
    ? ([...profiles]
        .filter((profile) => profile.id !== active.id && profile.version < active.version)
        .sort((a, b) => b.version - a.version)[0] ?? null)
    : null
  const previousGlobalProfile = activeGlobal
    ? ([...globalProfiles]
        .filter((profile) => profile.id !== activeGlobal.id && profile.version < activeGlobal.version)
        .sort((a, b) => b.version - a.version)[0] ?? null)
    : null
  const runs = detail?.runs ?? []
  const completed = runs.filter((run) => run.status !== 'running')
  const failures = completed.filter((run) =>
    ['failed', 'cancelled', 'interrupted', 'max_steps'].includes(run.status),
  ).length
  const avgSteps =
    completed.length > 0
      ? completed.reduce((sum, run) => sum + run.steps, 0) / completed.length
      : 0
  const canPropose = Boolean(workspace) && hasKey && completed.length >= 3
  const policy = detail?.evolution.policy ?? DEFAULT_EVOLUTION_POLICY
  const cycles = detail?.evolution.cycles ?? []
  const lastCycle = cycles[0] ?? null
  /**
   * Records are kept until the user clears them, so the panel cannot simply
   * dump everything. The default view ranks by the reviewer score and shows the
   * best 20; "show all" reveals the remaining rounds in the same order.
   */
  const rankedCycles = [...cycles].sort((left, right) => {
    const leftScore = typeof left.score === 'number' ? left.score : -1
    const rightScore = typeof right.score === 'number' ? right.score : -1
    if (rightScore !== leftScore) return rightScore - leftScore
    return right.startedAt.localeCompare(left.startedAt)
  })
  const visibleCycles = showAllCycles ? rankedCycles : rankedCycles.slice(0, HISTORY_PREVIEW)
  const policyVersions = detail?.evolution.policyVersions ?? []
  const activePolicyVersion = policyVersions.find((version) => version.status === 'active') ?? null
  const canRollbackPolicy = policyVersions.some(
    (version) => version.status === 'retired' && version.activatedAt,
  )
  const canRunCycle = Boolean(workspace) && hasKey && completed.length >= policy.minRuns

  const runCycle = async () => {
    if (busy) return
    setBusy('cycle')
    try {
      await onRunEvolution()
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const toggleAuto = async () => {
    if (busy) return
    setBusy('auto-toggle')
    try {
      await onToggleAutoEvolve(!autoEvolve)
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const improveFlow = async () => {
    if (
      !window.confirm(
        t("让 Pilot 调整自己的进化流程？\n\n它会根据历史轮次提出新的节奏与阈值，交给独立模型评审，通过后自动启用。所有数值都有硬上限，你随时可以回滚。"),
      )
    ) {
      return
    }
    setBusy('meta')
    try {
      await onImproveEvolution()
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const rollbackPolicy = async () => {
    if (!window.confirm(t("回滚到上一个进化机制版本？当前版本的节奏和阈值会退役，但不会被删除。"))) {
      return
    }
    setBusy('policy-rollback')
    try {
      await onRollbackEvolutionPolicy()
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const clearHistory = async () => {
    if (
      !window.confirm(
        t(
          "清理全部进化记录？历次进化轮次与已退役的版本都会被删除，当前生效的机制保留不变。此操作不可撤销。",
        ),
      )
    ) {
      return
    }
    setBusy('clear-history')
    try {
      await onClearHistory()
      setShowAllCycles(false)
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const propose = async () => {
    if (busy) return
    setBusy('propose')
    try {
      await onPropose()
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const review = async (profile: ProfileVersion) => {
    const key = `review:${profile.id}`
    setBusy(key)
    try {
      const result = await onReview(profile.id)
      if (result.activated) {
        window.alert(
          t("评审通过（{v1} 分），版本 v{v2} 已自动启用。", { v1: result.profile.review?.score ?? 0, v2: result.profile.version }),
        )
      } else if (result.profile.review?.pass && !isReady(result.profile.review)) {
        window.alert(
          t("评审通过（{v1} 分），但还不能切换：\n{v2}", {
            v1: result.profile.review.score,
            v2: (result.profile.review.activation?.reasons ?? []).join('\n'),
          }),
        )
      } else {
        window.alert(
          t("评审未通过（{v1} 分）。\n\n{v2}", { v1: result.profile.review?.score ?? 0, v2: result.profile.review?.notes ?? '' }),
        )
      }
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  /**
   * Run the paired benchmark and report what actually differed. The result is
   * shown in the review card afterwards; the dialog here is only the summary so
   * a user who never opens the card still learns the verdict.
   */
  const benchmark = async (profile: ProfileVersion, global = false) => {
    const key = `benchmark:${profile.id}`
    setBusy(key)
    try {
      const report = global
        ? await onBenchmarkGlobal(profile.id)
        : await onBenchmark(profile.id)
      const { comparison, ruler } = report
      const label =
        comparison.verdict === 'better'
          ? t('实测更优')
          : comparison.verdict === 'worse'
            ? t('实测更差')
            : comparison.verdict === 'inconclusive'
              ? t('实测无明显差异')
              : t('样本不足')
      // 「无明显差异」有两种完全不同的意思：两版真相当，或者这套题根本分不开。
      // 把尺子的状态直接写在结论下面，读者不用去翻题库版本号。
      // 每个 t() 只包一句单行文案：换行在外面拼，扫描脚本才能逐条对出英文。
      const lines = [`${label}`, t('候选 {v1} 胜 / {v2} 负 / {v3} 平', {
        v1: comparison.wins,
        v2: comparison.losses,
        v3: comparison.ties,
      }), ...comparison.reasons]
      if (ruler) {
        lines.push(
          ruler.separating > 0
            ? t('尺子：题库 v{v1} 的 {v2}/{v3} 组任务真正分开了两个版本。', {
                v1: ruler.version,
                v2: ruler.separating,
                v3: ruler.pairs,
              })
            : t('尺子：题库 v{v1} 的 {v2} 组任务里没有一组能分开两个版本——这是「题测不出来」，不是「两版一样」。', {
                v1: ruler.version,
                v2: ruler.pairs,
              }),
        )
        lines.push(
          ruler.nextTaskIds.length > 0
            ? t('下一轮换题库 v{v1}：新增 {v2}。', {
                v1: ruler.nextVersion,
                v2: ruler.nextTaskIds.join('、'),
              })
            : t('题库维持 v{v1}：{v2}', {
                v1: ruler.nextVersion,
                v2: ruler.nextReasons[0] ?? t('本轮没有可升级的方向'),
              }),
        )
      }
      window.alert(lines.join('\n'))
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      // A missing key is the likeliest reason a benchmark cannot start, and the fix
      // sits one screen away; send the user to the reviewer section instead of a
      // dead-end toast.
      if (/api key/i.test(message)) {
        onError(t('实测对比需要一个可用的模型密钥，先在设置里配置。'))
        onOpenSettings?.()
      } else {
        onError(message)
      }
    } finally {
      setBusy(null)
    }
  }

  const activate = async (profile: ProfileVersion, force: boolean) => {
    if (
      force &&
      !window.confirm(
        t("以风险自担方式启用 v{v1}？\n\n独立评审未通过或尚未通过时，强制启用可能让后续运行退化。你随时可以回滚。", { v1: profile.version }),
      )
    ) {
      return
    }
    const key = `activate:${profile.id}`
    setBusy(key)
    try {
      await onActivate(profile.id, force)
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const remove = async (profile: ProfileVersion) => {
    if (!window.confirm(t("删除候选版本 v{v1}？", { v1: profile.version }))) return
    const key = `delete:${profile.id}`
    setBusy(key)
    try {
      await onDelete(profile.id)
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const promote = async (profile: ProfileVersion) => {
    if (
      !window.confirm(
        t("把工作区画像 v{v1} 提升为全局候选？\n\nPilot 会把项目专属规则泛化成跨项目规则，生成一份全局草稿；它仍需独立评审和你的手动启用。", { v1: profile.version }),
      )
    ) {
      return
    }
    const key = `promote:${profile.id}`
    setBusy(key)
    try {
      const draft = await onPromote(profile.id)
      window.alert(t("已生成全局候选 v{v1}。请先做独立评审，再手动启用。", { v1: draft.version }))
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const synthesizeGlobal = async () => {
    if (
      !window.confirm(
        t("从所有工作区提炼通用规则？\n\nPilot 会分三步做：先逐个工作区读已启用的画像和真实运行记录（成败、步数、工具报错原文、改完有没有验证），再让模型反思哪些经验真的跨项目、哪些只是单个项目的噪音，最后才写出规则和一份可以核对的报告。\n\n产物仍然只是全局草稿：不会自动启用，仍需你手动开启。没有启用画像的工作区会自动跳过。这个动作会调用三次模型，通常需要一到两分钟。"),
      )
    ) {
      return
    }
    const key = 'synthesize:global'
    setBusy(key)
    try {
      const draft = await onSynthesizeGlobal()
      window.alert(t("已生成全局草稿 v{v1}。它不会自动启用：请先做独立评审，再手动开启。", { v1: draft.version }))
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const explain = async (profile: ProfileVersion, scope: 'workspace' | 'global') => {
    const key = `explain:${profile.id}`
    setBusy(key)
    try {
      await onExplainProfile(profile.id, scope)
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const localize = async (profile: ProfileVersion, scope: 'workspace' | 'global') => {
    if (
      !window.confirm(
        t("为 v{v1} 生成中文版本？\n\nPilot 会生成一份新的中文草稿，不会修改或停用当前版本；草稿仍需独立评审后才能启用。命令、路径、工具名和代码标识会保持原样。", { v1: profile.version }),
      )
    ) {
      return
    }
    const key = `localize:${profile.id}`
    setBusy(key)
    try {
      const draft = await onLocalize(profile.id, scope)
      window.alert(t("已生成中文版本 v{v1}（草稿）。它不会自动启用。", { v1: draft.version }))
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const reviewGlobal = async (profile: ProfileVersion) => {
    const key = `review:${profile.id}`
    setBusy(key)
    try {
      const result = await onReviewGlobal(profile.id)
      if (result.profile.review?.pass && isReady(result.profile.review)) {
        window.alert(
          t("全局评审通过（{v1} 分）。\n\n全局规则影响所有工作区，不会自动启用；请确认后手动启用 v{v2}。", { v1: result.profile.review.score, v2: result.profile.version }),
        )
      } else if (result.profile.review?.pass) {
        window.alert(
          t("全局评审通过（{v1} 分），但还不能切换：\n{v2}", {
            v1: result.profile.review.score,
            v2: (result.profile.review.activation?.reasons ?? []).join('\n'),
          }),
        )
      } else {
        window.alert(
          t("全局评审未通过（{v1} 分）。\n\n{v2}", { v1: result.profile.review?.score ?? 0, v2: result.profile.review?.notes ?? '' }),
        )
      }
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const activateGlobal = async (profile: ProfileVersion, force: boolean) => {
    if (
      force &&
      !window.confirm(
        t("以风险自担方式启用全局画像 v{v1}？\n\n它会应用到所有工作区；评审未通过时可能让多个项目一起退化。你随时可以回滚。", { v1: profile.version }),
      )
    ) {
      return
    }
    const key = `activate:${profile.id}`
    setBusy(key)
    try {
      await onActivateGlobal(profile.id, force)
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const removeGlobal = async (profile: ProfileVersion) => {
    if (!window.confirm(t("删除全局候选版本 v{v1}？", { v1: profile.version }))) return
    const key = `delete:${profile.id}`
    setBusy(key)
    try {
      await onDeleteGlobal(profile.id)
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const rollbackGlobal = async () => {
    if (
      !window.confirm(
        t("回滚到上一个全局版本？当前全局版本会退役，但不会被删除；所有工作区都会受到影响。"),
      )
    ) {
      return
    }
    setBusy('global-rollback')
    try {
      await onRollbackGlobal()
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const rollback = async () => {
    if (!window.confirm(t("回滚到上一个已启用的版本？当前版本会退役，但不会被删除。"))) return
    setBusy('rollback')
    try {
      await onRollback()
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="page panel-page">
      <div className="page-head">
        <div>
          <div className="page-eyebrow">
            <SparkIcon width={13} height={13} />
            {t("自学习循环")}</div>
          <h1>{t("自我进化")}</h1>
          <p>
            {t("Pilot 从真实运行中反思，提出行为改进；每个版本都要经过独立模型评审，通过后才会生效，并且随时可回滚。")}</p>
        </div>
        <div className="stat-strip">
          <div className="stat">
            <strong>{completed.length}</strong>
            <span>{t("次运行")}</span>
          </div>
          <div className="stat">
            <strong>{failures}</strong>
            <span>{t("次异常")}</span>
          </div>
          <div className="stat">
            <strong>{avgSteps.toFixed(1)}</strong>
            <span>{t("平均步数")}</span>
          </div>
          <div className="stat">
            <strong>{active ? `v${active.version}` : t("内置默认")}</strong>
            <span>{t("当前版本")}</span>
          </div>
        </div>
      </div>

      <div className="evolution-flow">
        <div>
          <span>01</span>
          <strong>{t("真实运行")}</strong>
          <p>{t("每次任务记录步数、工具错误、tokens 和你的反馈。")}</p>
        </div>
        <div>
          <span>02</span>
          <strong>{t("反思与提案")}</strong>
          <p>{t("模型基于证据提出提示词增补和策略调整，而不是随意改写代码。")}</p>
        </div>
        <div>
          <span>03</span>
          <strong>{t("独立评审")}</strong>
          <p>{t("另一个模型会话按 100 分制审查，≥ 75 分才自动启用。")}</p>
        </div>
        <div>
          <span>04</span>
          <strong>{t("可回滚")}</strong>
          <p>{t("旧版本保留为历史；效果变差可以一键退回。")}</p>
        </div>
      </div>

      <section className="evolution-section system-evolution">
        <div className="evolution-section-head">
          <div>
            <h2>{t("系统级自动进化")}</h2>
            <p>
              {t("不需要写代码。Pilot 自动收集近期任务、提出改进、交给独立模型评审；通过后自动启用，失败率明显上升时自动回滚。")}</p>
          </div>
          <div className="section-actions">
            <label className={`toggle-inline${autoEvolve ? ' is-on' : ''}`}>
              <input
                type="checkbox"
                checked={autoEvolve}
                disabled={busy === 'auto-toggle'}
                onChange={() => void toggleAuto()}
              />
              <span>{autoEvolve ? t("自动运行已开启") : t("自动运行已关闭")}</span>
            </label>
            <button
              type="button"
              className="button primary small"
              onClick={() => void runCycle()}
              disabled={!canRunCycle || busy === 'cycle'}
              title={
                !hasKey
                  ? t("需要先配置 API Key")
                  : completed.length < policy.minRuns
                    ? t("至少需要 {v1} 次运行记录", { v1: policy.minRuns })
                    : t("立即运行一轮系统进化")
              }
            >
              {busy === 'cycle' ? <i className="spinner" /> : <SparkIcon width={14} height={14} />}
              {busy === 'cycle' ? t("进化中…") : t("立即进化")}
            </button>
          </div>
        </div>

        {lastCycle ? (
          <CycleTimeline cycle={lastCycle} />
        ) : (
          <div className="empty-panel compact">
            <SparkIcon width={22} height={22} />
            <strong>{t("还没有运行过系统进化")}</strong>
            <span>
              {t("完成至少 {v1} 次任务后，可以点“立即进化”，或开启自动运行让 Pilot 自己开始。", { v1: policy.minRuns })}</span>
          </div>
        )}

        <div className="policy-card">
          <div className="policy-card-head">
            <span className="profile-version small">
              {activePolicyVersion ? `v${activePolicyVersion.version}` : t("内置默认")}
            </span>
            <span className="profile-source">{t("进化机制")}</span>
            <span className="muted">
              {t("每 {v1} 次运行 · 评审 ≥ {v2} 分 · 观察 {v3} 次", {
                v1: policy.cooldownRuns,
                v2: policy.reviewScore,
                v3: policy.watchRuns,
              })}
            </span>
          </div>
          <div className="policy-chips">
            <span>{policy.autoApply ? t("评审通过后自动启用") : t("评审通过后手动启用")}</span>
            <span>{t("证据窗口 {v1} 次", { v1: policy.evidenceRuns })}</span>
            <span>{t("失败率上升 {v1} 个百分点即回滚", { v1: policy.regressionDelta })}</span>
            <span>{t("每 {v1} 轮自检一次流程", { v1: policy.metaEvery })}</span>
          </div>
          {policy.focus ? (
            <p className="policy-focus">{t("当前进化重点：{v1}", { v1: policy.focus })}</p>
          ) : null}
          {activePolicyVersion?.review ? (
            <div className={`review-card review-${activePolicyVersion.review.pass ? 'pass' : 'fail'}`}>
              <div className={`review-score tone-${scoreTone(activePolicyVersion.review.score)}`}>
                <strong>{activePolicyVersion.review.score}</strong>
                <span>/ 100</span>
              </div>
              <div className="review-body">
                <div className="review-head">
                  <span>{t("流程评审")}</span>
                  <span className="review-model">{activePolicyVersion.review.model}</span>
                  <span className="review-date">
                    {formatRelative(activePolicyVersion.review.at)}
                  </span>
                </div>
                <p>{activePolicyVersion.review.notes}</p>
                {activePolicyVersion.review.risks.length > 0 ? (
                  <ul className="review-risks">
                    {activePolicyVersion.review.risks.map((risk, index) => (
                      <li key={`${index}-${risk.slice(0, 12)}`}>{risk}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </div>
          ) : null}
          {activePolicyVersion ? (
            <details className="prompt-addendum">
              <summary>{t("查看本次流程调整理由")}</summary>
              <pre>{activePolicyVersion.rationale}</pre>
            </details>
          ) : null}
          <div className="profile-actions">
            <button
              type="button"
              className="button ghost small"
              onClick={() => void improveFlow()}
              disabled={busy === 'meta' || !workspace}
              title={workspace ? t("让 Pilot 根据历史轮次调整自己的阈值与节奏") : t("需要先打开工作区")}
            >
              {busy === 'meta' ? <i className="spinner" /> : <SparkIcon width={14} height={14} />}
              {busy === 'meta' ? t("调整中…") : t("改进进化机制")}
            </button>
            {canRollbackPolicy ? (
              <button
                type="button"
                className="button ghost small"
                onClick={() => void rollbackPolicy()}
                disabled={busy === 'policy-rollback'}
              >
                {busy === 'policy-rollback' ? (
                  <i className="spinner" />
                ) : (
                  <RefreshIcon width={14} height={14} />
                )}
                {t("回滚进化机制")}
              </button>
            ) : null}
            <span className="profile-active-note">
              <InfoIcon width={13} height={13} />
              {t("阈值和节奏可以被进化，但独立评审、证据要求和回滚不会被关闭。")}
            </span>
          </div>
        </div>
      </section>

      {/* 进化历史：记录不再自动裁剪，所以这里自己控制展示量（默认评分前 20）。 */}
      <section className="evolution-section">
        <div className="evolution-section-head">
          <div>
            <h2>{t("进化历史")}</h2>
            <p>
              {t(
                "所有轮次都会保留，不再自动删除；默认按评审分数从高到低显示前 {v1} 轮。",
                { v1: HISTORY_PREVIEW },
              )}</p>
          </div>
          <div className="section-actions">
            <span className="section-count">{t("{v1} 轮记录", { v1: cycles.length })}</span>
            {rankedCycles.length > HISTORY_PREVIEW ? (
              <button
                type="button"
                className="button ghost small"
                onClick={() => setShowAllCycles((value) => !value)}
              >
                {showAllCycles
                  ? t("只看前 {v1} 轮", { v1: HISTORY_PREVIEW })
                  : t("展开全部 {v1} 轮", { v1: rankedCycles.length })}
              </button>
            ) : null}
            {cycles.length > 0 ? (
              <button
                type="button"
                className="button ghost small danger"
                onClick={() => void clearHistory()}
                disabled={busy === 'clear-history'}
              >
                {busy === 'clear-history' ? (
                  <i className="spinner" />
                ) : (
                  <TrashIcon width={13} height={13} />
                )}
                {t("清理历史")}
              </button>
            ) : null}
          </div>
        </div>
        {cycles.length === 0 ? (
          <div className="empty-panel compact">
            <SparkIcon width={22} height={22} />
            <strong>{t("还没有进化记录")}</strong>
            <span>{t("跑过一轮系统进化后，这里会按评分列出每次尝试。")}</span>
          </div>
        ) : (
          <div className="cycle-history">
            {visibleCycles.map((cycle, index) => (
              <details className="cycle-history-row" key={cycle.id}>
                <summary>
                  <span className="cycle-history-rank">{index + 1}</span>
                  <span className={`cycle-status tone-${cycleTone(cycle.status)}`}>
                    {cycle.status === 'completed'
                      ? t("完成")
                      : cycle.status === 'rejected'
                        ? t("未采用")
                        : t("失败")}
                  </span>
                  {typeof cycle.score === 'number' ? (
                    <span className="cycle-history-score">
                      {t("{v1} 分", { v1: cycle.score })}
                    </span>
                  ) : (
                    <span className="cycle-history-score muted">{t("无评分")}</span>
                  )}
                  <span className="cycle-history-summary">{cycle.summary}</span>
                  <span className="muted cycle-history-time">
                    {formatRelative(cycle.startedAt)}
                  </span>
                </summary>
                <CycleTimeline cycle={cycle} />
              </details>
            ))}
          </div>
        )}
      </section>

      <section className="evolution-section">
        <div className="evolution-section-head">
          <div>
            <h2>{t("全局画像")}</h2>
            <p>
              {t("跨所有工作区生效。由工作区画像提升而来，评审通过后仍需你手动启用，避免一个项目的经验影响所有项目。")}</p>
          </div>
          <div className="section-actions">
            {activeGlobal ? (
              <button
                type="button"
                className="button ghost small"
                onClick={() => void rollbackGlobal()}
                disabled={busy === 'global-rollback'}
              >
                {busy === 'global-rollback' ? (
                  <i className="spinner" />
                ) : (
                  <RefreshIcon width={14} height={14} />
                )}
                {t("回滚全局版本")}</button>
            ) : null}
            <button
              type="button"
              className="button ghost small"
              onClick={() => void synthesizeGlobal()}
              disabled={busy === 'synthesize:global'}
            >
              {busy === 'synthesize:global' ? (
                <i className="spinner" />
              ) : (
                <SparkIcon width={14} height={14} />
              )}
              {t("提炼所有工作区的通用规则")}</button>
            <span className="section-count">{globalDrafts.length} {t("份全局候选")}</span>
          </div>
        </div>

        {activeGlobal ? (
          <div className="active-profile-card">
            <div className="active-profile-top">
              <div>
                <span className="profile-version large">v{activeGlobal.version}</span>
                <span className="active-chip">
                  <CheckIcon width={11} height={11} />
                  {t("全局生效中")}</span>
                <span className="profile-source">{sourceLabel(activeGlobal.source)}</span>
              </div>
              <span className="muted">
                {t("启用")}{activeGlobal.activatedAt ? formatRelative(activeGlobal.activatedAt) : ''}
              </span>
            </div>
            <ProfileDecision
              profile={activeGlobal}
              baseline={previousGlobalProfile}
              scope="global"
              mode="active"
              busy={busy === `explain:${activeGlobal.id}`}
              onExplain={() => void explain(activeGlobal, 'global')}
              onOpenSettings={onOpenSettings}
            />
            <details className="profile-technical">
              <summary>{t("技术细节（给想看原文的人）")}</summary>
              <p>{activeGlobal.rationale}</p>
              <EvidenceGrid profile={activeGlobal} />
            </details>
            <details className="prompt-addendum">
              <summary>{t("查看全局提示词增补")}</summary>
              <pre>{activeGlobal.promptAddendum}</pre>
            </details>
            {needsChinese(activeGlobal) ? (
              <div className="profile-actions">
                <button
                  type="button"
                  className="button ghost small"
                  disabled={busy === `localize:${activeGlobal.id}`}
                  onClick={() => void localize(activeGlobal, 'global')}
                >
                  {busy === `localize:${activeGlobal.id}` ? (
                    <i className="spinner" />
                  ) : (
                    <SparkIcon width={14} height={14} />
                  )}
                  {t("生成中文版")}</button>
                <span className="profile-active-note">{t("不会修改当前生效版本，中文草稿需重新评审。")}</span>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="empty-panel">
            <UsersIcon width={28} height={28} />
            <strong>{t("尚未启用全局画像")}</strong>
            <span>
              {t("工作区画像运行稳定后，可以点击“提升为全局候选”，让跨项目仍然成立的经验在所有工作区生效。")}</span>
          </div>
        )}

        {globalDrafts.length > 0 ? (
          <div className="profile-list">
            {globalDrafts.map((profile) => (
              <ProfileCard
                profile={profile}
                baseline={activeGlobal}
                runs={runs}
                busy={busy}
                suiteVersion={benchmarkSuiteVersion}
                global
                key={profile.id}
                onReview={(item) => void reviewGlobal(item)}
                onBenchmark={(item) => void benchmark(item, true)}
                onActivate={(item, force) => void activateGlobal(item, force)}
                onDelete={(item) => void removeGlobal(item)}
                onLocalize={(item, scope) => void localize(item, scope)}
                onExplain={(item, scope) => void explain(item, scope)}
                onOpenSettings={onOpenSettings}
              />
            ))}
          </div>
        ) : null}

        {globalRetired.length > 0 ? (
          <details className="retired-section">
            <summary>
              <HistoryIcon width={14} height={14} />
              {t("全局历史版本 ·")}{globalRetired.length}
            </summary>
            <div className="retired-list">
              {globalRetired.map((profile) => (
                <div className="retired-row" key={profile.id}>
                  <span className="profile-version small">v{profile.version}</span>
                  <span className="retired-rationale">{profile.rationale}</span>
                  <span className="muted">
                    {profile.retiredAt ? formatRelative(profile.retiredAt) : ''}
                  </span>
                  {profile.review?.comparison ? (
                    <button
                      type="button"
                      className="button ghost tiny"
                      onClick={() =>
                        void activateGlobal(profile, profile.review?.pass !== true)
                      }
                    >
                      {t("重新启用")}</button>
                  ) : (
                    <button
                      type="button"
                      className="button ghost tiny"
                      title={t(
                        "这个版本没有实测记录，启用前必须先和当前版本跑同一批基准任务。",
                      )}
                      disabled={busy === `benchmark:${profile.id}`}
                      onClick={() => void benchmark(profile, true)}
                    >
                      {t("实测对比")}</button>
                  )}
                </div>
              ))}
            </div>
          </details>
        ) : null}
      </section>

      <section className="evolution-section">
        <div className="evolution-section-head">
          <div>
            <h2>{t("当前工作区画像")}</h2>
            <p>
              {t("只对")}{workspace?.name ?? t("当前工作区")} {t("生效。画像按工作区保存，切换工作区会看到各自的版本。")}</p>
          </div>
          <div className="section-actions">
            {active ? (
              <button
                type="button"
                className="button ghost small"
                onClick={() => void promote(active)}
                disabled={busy === `promote:${active.id}`}
              >
                {busy === `promote:${active.id}` ? (
                  <i className="spinner" />
                ) : (
                  <SparkIcon width={14} height={14} />
                )}
                {t("提升为全局候选")}</button>
            ) : null}
            {active ? (
              <button
                type="button"
                className="button ghost small"
                onClick={() => void rollback()}
                disabled={busy === 'rollback'}
              >
                {busy === 'rollback' ? <i className="spinner" /> : <RefreshIcon width={14} height={14} />}
                {t("回滚到上一版本")}</button>
            ) : null}
            <button
              type="button"
              className="button primary small"
              onClick={() => void propose()}
              disabled={!canPropose || busy === 'propose'}
              title={
                !hasKey
                  ? t("需要先配置 API Key")
                  : completed.length < 3
                    ? t("至少需要 3 次运行记录")
                    : t("让 Pilot 基于近期运行提出改进")
              }
            >
              {busy === 'propose' ? <i className="spinner" /> : <SparkIcon width={14} height={14} />}
              {busy === 'propose' ? t("分析中…") : t("生成新版本")}
            </button>
          </div>
        </div>

        {active ? (
          <div className="active-profile-card">
            <div className="active-profile-top">
              <div>
                <span className="profile-version large">v{active.version}</span>
                <span className="active-chip">
                  <CheckIcon width={11} height={11} />
                  {t("生效中")}</span>
                <span className="profile-source">{sourceLabel(active.source)}</span>
              </div>
              <span className="muted">
                {t("启用")}{active.activatedAt ? formatRelative(active.activatedAt) : ''}
              </span>
            </div>
            <ProfileDecision
              profile={active}
              baseline={previousProfile}
              scope="workspace"
              mode="active"
              runs={runs}
              busy={busy === `explain:${active.id}`}
              onExplain={() => void explain(active, 'workspace')}
              onOpenSettings={onOpenSettings}
            />
            <details className="profile-technical">
              <summary>{t("技术细节（给想看原文的人）")}</summary>
              <p>{active.rationale}</p>
              <EvidenceGrid profile={active} />
            </details>
            <details className="prompt-addendum">
              <summary>{t("查看提示词增补")}</summary>
              <pre>{active.promptAddendum}</pre>
            </details>
            {needsChinese(active) ? (
              <div className="profile-actions">
                <button
                  type="button"
                  className="button ghost small"
                  disabled={busy === `localize:${active.id}`}
                  onClick={() => void localize(active, 'workspace')}
                >
                  {busy === `localize:${active.id}` ? (
                    <i className="spinner" />
                  ) : (
                    <SparkIcon width={14} height={14} />
                  )}
                  {t("生成中文版")}</button>
                <span className="profile-active-note">{t("不会修改当前生效版本，中文草稿需重新评审。")}</span>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="empty-panel">
            <UsersIcon width={28} height={28} />
            <strong>{t("当前工作区尚未启用画像")}</strong>
            <span>
              {t("这个工作区还没有自己的运行画像；画像按工作区保存，其他工作区的版本不会显示在这里。 累计至少 3 次真实任务后，可以手动生成第一份候选版本。")}{canPropose ? '' : hasKey ? t(" 继续完成几个任务即可。") : t(" 先在设置中配置 API Key。")}
            </span>
          </div>
        )}
      </section>

      <section className="evolution-section">
        <div className="evolution-section-head">
          <div>
            <h2>{t("候选版本")}</h2>
            <p>{t("草稿不会影响运行，除非通过评审或被你手动启用。")}</p>
          </div>
          <span className="section-count">{drafts.length} {t("份草稿")}</span>
        </div>

        {drafts.length === 0 ? (
          <div className="empty-panel compact">
            <SparkIcon width={24} height={24} />
            <strong>{t("没有待处理的候选版本")}</strong>
            <span>
              {canPropose
                ? t("点击“生成新版本”，Pilot 会分析近期运行并提出一份改进草稿。")
                : t("完成更多真实任务后，Pilot 才能总结出可靠的改进。")}
            </span>
          </div>
        ) : (
          <div className="profile-list">
            {drafts.map((profile) => (
              <ProfileCard
                profile={profile}
                baseline={active}
                runs={runs}
                busy={busy}
                suiteVersion={benchmarkSuiteVersion}
                key={profile.id}
                onReview={(item) => void review(item)}
                onBenchmark={(item) => void benchmark(item)}
                onActivate={(item, force) => void activate(item, force)}
                onDelete={(item) => void remove(item)}
                onPromote={(item) => void promote(item)}
                onLocalize={(item, scope) => void localize(item, scope)}
                onExplain={(item, scope) => void explain(item, scope)}
                onOpenSettings={onOpenSettings}
              />
            ))}
          </div>
        )}
      </section>

      {retired.length > 0 ? (
        <section className="evolution-section">
          <details className="retired-section">
            <summary>
              <HistoryIcon width={14} height={14} />
              {t("历史版本 ·")}{retired.length}
            </summary>
            <div className="retired-list">
              {retired.map((profile) => (
                <div className="retired-row" key={profile.id}>
                  <span className="profile-version small">v{profile.version}</span>
                  <span className="retired-rationale">{profile.rationale}</span>
                  <span className="muted">
                    {profile.retiredAt ? formatRelative(profile.retiredAt) : ''}
                  </span>
                  {profile.review?.comparison ? (
                    <button
                      type="button"
                      className="button ghost tiny"
                      onClick={() => void activate(profile, profile.review?.pass !== true)}
                    >
                      {t("重新启用")}</button>
                  ) : (
                    <button
                      type="button"
                      className="button ghost tiny"
                      title={t(
                        "这个版本没有实测记录，启用前必须先和当前版本跑同一批基准任务。",
                      )}
                      disabled={busy === `benchmark:${profile.id}`}
                      onClick={() => void benchmark(profile)}
                    >
                      {t("实测对比")}</button>
                  )}
                </div>
              ))}
            </div>
          </details>
        </section>
      ) : null}

      <section className="evolution-section">
        <div className="evolution-section-head">
          <div>
            <h2>{t("运行证据")}</h2>
            <p>{t("Pilot 的进化提案只基于这些真实运行记录。")}</p>
          </div>
          <span className="section-count">{runs.length} {t("条记录")}</span>
        </div>
        <RunsTable runs={runs} />
      </section>
    </div>
  )
}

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
import { SelfSourceSection } from './SelfSourceSection'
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

/**
 * 源码进化：把源码级实验版、个人版本与官方贡献、源码来源三块从「自我进化」页签
 * 搬到一个独立组件，好让「自循环进化」页签把它们和循环控制面放在一起。
 *
 * 逻辑一行没改：状态与调用都还是原来那一套，只是换了挂载位置。
 */
export function SourceEvolutionPanel({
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
  const [personalBusy, setPersonalBusy] = useState<string | null>(null)
  const [personal, setPersonal] = useState<PersonalEvolutionState | null>(null)

  const openSelfSource = async () => {
    if (busy) return
    setBusy('self-source')
    try {
      await onOpenSelfSource()
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const chatSelfSource = async () => {
    if (busy) return
    setBusy('self-source')
    try {
      await onChatSelfSource()
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(null)
    }
  }

  const refreshPersonal = useCallback(async () => {
    try {
      setPersonal(await onLoadPersonal())
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [onError, onLoadPersonal])

  useEffect(() => {
    void refreshPersonal()
  }, [refreshPersonal])

  const refreshPersonalNow = async () => {
    if (personalBusy) return
    setPersonalBusy('refresh')
    try {
      await refreshPersonal()
    } finally {
      setPersonalBusy(null)
    }
  }

  const savePersonal = async () => {
    if (personalBusy) return
    const fallback = new Date().toLocaleString()
    const name = window.prompt(t("给这个个人版本起个名字"), t("我的版本 {v1}", { v1: fallback }))
    if (!name?.trim()) return
    const note = window.prompt(t("说明你希望这个版本改进什么（可留空）"), '') ?? ''
    setPersonalBusy('save')
    try {
      const version = await onSavePersonalVersion({ name: name.trim(), note: note.trim() })
      await refreshPersonal()
      window.alert(
        version.buildPath
          ? t("已保存版本“{v1}”，共 {v2} 个文件改动；已关联最新实验版。", {
              v1: version.name,
              v2: version.files.length,
            })
          : t("已保存版本“{v1}”，共 {v2} 个文件改动。让 Pilot 构建个人版后会关联新的实验版。", {
              v1: version.name,
              v2: version.files.length,
            }),
      )
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setPersonalBusy(null)
    }
  }

  const askBuild = async () => {
    if (personalBusy || !personal?.available || !hasKey) return
    setPersonalBusy('build')
    try {
      await onAskBuild(personal.sourcePath)
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setPersonalBusy(null)
    }
  }

  const validationText = (report: PersonalUpgradeReport): string =>
    [report.message, report.output ? report.output.slice(-1_500) : ''].filter(Boolean).join('\n\n')

  const runValidation = async () => {
    if (personalBusy) return
    setPersonalBusy('validate')
    try {
      const report = await onValidatePersonalUpgrade()
      await refreshPersonal()
      window.alert(
        report.validation === 'passed'
          ? t("检查通过：typecheck 和测试都通过了。")
          : t("检查未完成：{v1}\n\n{v2}", {
              v1: report.message ?? '',
              v2: report.output ? report.output.slice(-1_500) : '',
            }),
      )
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setPersonalBusy(null)
    }
  }

  const fixUpgrade = async () => {
    const report = personal?.lastUpgrade
    if (!report) return
    if (
      !window.confirm(
        t("让 Pilot 检查并修复合并结果？它会在聊天里读取 typecheck/测试输出，处理跨文件调用不一致，然后重新构建个人版。"),
      )
    ) {
      return
    }
    await onAskFixUpgrade(personal.sourcePath, validationText(report), report.toVersion)
  }

  const rollbackMerge = async () => {
    if (personalBusy || !personal?.lastUpgrade) return
    if (
      !window.confirm(
        t("撤销上次合并？\n\n会恢复合并前自动备份的文件；合并后你对这些文件的修改会丢失。源码回到旧基线，官方更新仍可再次合并。"),
      )
    ) {
      return
    }
    setPersonalBusy('rollback')
    try {
      await onRollbackPersonalUpgrade()
      await refreshPersonal()
      window.alert(t("已撤销合并，个人源码已恢复到合并前。"))
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setPersonalBusy(null)
    }
  }

  const mergeUpgrade = async () => {
    if (personalBusy || !personal?.available) return
    setPersonalBusy('upgrade')
    try {
      const plan = await onPreparePersonalUpgrade()
      if (!plan.available) {
        await refreshPersonal()
        return
      }
      if (plan.requiresManual) {
        if (
          window.confirm(
            t(
              "官方已经升级到 v{v1}，但找不到升级前保存的官方基线，无法自动合并。\n\n新版官方源码会复制到 .pilot-upgrade/official，然后让 Pilot 对照迁移，并保留你的改动。继续？",
              { v1: plan.toVersion },
            ),
          )
        ) {
          await onAskResolveUpgrade(
            personal.sourcePath,
            [],
            plan.toVersion,
            plan.officialCopyPath ?? '.pilot-upgrade/official',
          )
        }
        return
      }
      if (
        !window.confirm(
          t(
            "把官方 v{v1} 合并进你的个人源码：\n\n官方更新 {v2} 个文件，保留你的改动 {v3} 个，自动合并 {v4} 个，冲突 {v5} 个。\n\n合并前会自动备份当前个人源码。继续？",
            {
              v1: plan.toVersion,
              v2: plan.counts.upstream,
              v3: plan.counts.kept,
              v4: plan.counts.merged,
              v5: plan.counts.conflicts,
            },
          ),
        )
      ) {
        return
      }
      const result = await onApplyPersonalUpgrade()
      await refreshPersonal()
      window.alert(
        t(
          "已合并官方 v{v1}：写入 {v2} 个文件，自动合并 {v3} 个，冲突 {v4} 个。\n\n合并前的个人源码备份在：{v5}",
          {
            v1: result.toVersion,
            v2: result.applied,
            v3: result.merged,
            v4: result.conflicts.length,
            v5: result.backupPath,
          },
        ),
      )
      if (result.conflicts.length > 0) {
        if (
          window.confirm(
            t("有 {v1} 个文件还留着冲突标记。现在让 Pilot 合并它们？", {
              v1: result.conflicts.length,
            }),
          )
        ) {
          await onAskResolveUpgrade(
            personal.sourcePath,
            result.conflicts.map((conflict) => conflict.path),
            result.toVersion,
          )
        }
        return
      }
      // Textual merging cannot see cross-file semantics; gate the result.
      const report = await onValidatePersonalUpgrade()
      await refreshPersonal()
      if (report.validation === 'passed') {
        if (
          window.confirm(
            t("官方更新已合并，typecheck 和测试都通过。现在让 Pilot 重新构建个人版？"),
          )
        ) {
          await onAskBuild(personal.sourcePath)
        }
      } else if (report.validation === 'failed') {
        if (
          window.confirm(
            t(
              "官方更新已合并，但检查没有通过，可能存在跨文件调用不一致。现在让 Pilot 修复？",
            ),
          )
        ) {
          await onAskFixUpgrade(personal.sourcePath, validationText(report), result.toVersion)
        }
      } else {
        window.alert(
          t("官方更新已合并。{v1}\n\n接下来让 Pilot 安装依赖、运行测试并构建个人版。", {
            v1: report.message ?? '',
          }),
        )
        if (window.confirm(t("现在让 Pilot 构建并验证个人版？"))) {
          await onAskBuild(personal.sourcePath)
        }
      }
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setPersonalBusy(null)
    }
  }

  const restorePersonal = async (version: PersonalVersion) => {
    if (
      !window.confirm(
        t("把源码恢复到这个版本？\n\n只回写该版本记录的 {v1} 个文件；之后新增的其他改动会保留。", {
          v1: version.files.length,
        }),
      )
    ) {
      return
    }
    setPersonalBusy(`restore:${version.id}`)
    try {
      await onRestorePersonalVersion(version.id)
      await refreshPersonal()
      window.alert(t("已恢复到“{v1}”。", { v1: version.name }))
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setPersonalBusy(null)
    }
  }

  const submitPersonal = async (version: PersonalVersion) => {
    const note = window.prompt(
      t("向官方说明这个改动的价值（会附在贡献包里）"),
      version.note || version.name,
    )
    if (!note?.trim()) return
    if (
      !version.buildPath &&
      !window.confirm(
        t("这个版本还没有构建和测试过。跨文件逻辑可能在合并或改动后不一致，确认现在提交？"),
      )
    ) {
      return
    }
    if (
      personal?.uploadEndpoint &&
      !window.confirm(
        t("把这个版本的源码改动、提交说明和进化摘要上传到官方？\n\n不会上传工作区文件、会话或 API Key。上传后仍由维护者决定是否采纳。"),
      )
    ) {
      return
    }
    setPersonalBusy(`submit:${version.id}`)
    try {
      const record = await onSubmitPersonalVersion(version.id, note.trim())
      await refreshPersonal()
      if (record.status === 'uploaded') {
        window.alert(t("已提交官方。贡献包编号：{v1}", { v1: record.id }))
      } else if (record.status === 'failed') {
        window.alert(
          t("上传失败：{v1}\n\n贡献包已保存在：{v2}\n可以打开所在位置后手动发送。", {
            v1: record.error ?? t("未知错误"),
            v2: record.path,
          }),
        )
      } else {
        window.alert(
          t("贡献包已生成：{v1}\n\n当前没有配置官方上传通道，可以打开所在位置后通过官方渠道发送。", {
            v1: record.path,
          }),
        )
      }
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setPersonalBusy(null)
    }
  }

  const revealContribution = async (contribution: PersonalContribution) => {
    try {
      await onRevealPersonalContribution(contribution.id)
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught))
    }
  }

  return (
    <div className="evolution-sections">
      <section className="evolution-section">
        <div className="evolution-section-head">
          <div>
            <h2>{t("源码级进化（实验室）")}</h2>
            <p>
              {t("Pilot 可以在自己的源码工作区里修改代码、运行测试并构建实验版。实验版独立运行，不影响当前安装；工作区快照和旧构建目录都可以回退。")}</p>
          </div>
          <div className="section-actions">
            <span className="section-count">{t("需要 Node 22.12+ 与 pnpm")}</span>
            <button
              type="button"
              className="button primary small"
              onClick={() => void openSelfSource()}
              disabled={busy === 'self-source'}
            >
              {busy === 'self-source' ? (
                <i className="spinner" />
              ) : (
                <TerminalIcon width={14} height={14} />
              )}
              {t("打开自身源码工作区")}</button>
          </div>
        </div>
        <div className="evolution-flow">
          <div>
            <span>01</span>
            <strong>{t("修改源码")}</strong>
            <p>{t("按 SELF.md 的说明修改代码，先给出计划。")}</p>
          </div>
          <div>
            <span>02</span>
            <strong>{t("测试与构建")}</strong>
            <p>{t("运行 node scripts/self-build.mjs；测试或构建失败就停下。")}</p>
          </div>
          <div>
            <span>03</span>
            <strong>{t("运行实验版")}</strong>
            <p>{t("实验版在独立目录运行；建议先退出当前版本，避免两个实例同时写本地数据。")}</p>
          </div>
          <div>
            <span>04</span>
            <strong>{t("回退")}</strong>
            <p>{t("旧实验版目录保留，随时切回。")}</p>
          </div>
        </div>
      </section>

      <section className="evolution-section personal-evolution">
        <div className="evolution-section-head">
          <div>
            <h2>{t("个人版本与官方贡献")}</h2>
            <p>
              {t("不会写代码也能拥有自己的 Pilot：用聊天告诉它你想改进什么，它会修改自身源码、跑测试并构建个人版。满意后保存版本；特别有价值的改动可以打包提交官方，采纳后会合并进正式发行版。")}</p>
          </div>
          <div className="section-actions">
            <button
              type="button"
              className="button ghost small"
              onClick={() => void refreshPersonalNow()}
              disabled={personalBusy === 'refresh'}
            >
              {personalBusy === 'refresh' ? <i className="spinner" /> : <RefreshIcon width={14} height={14} />}
              {t("刷新")}</button>
            <button
              type="button"
              className="button primary small"
              onClick={() => void chatSelfSource()}
              disabled={!hasKey || busy === 'self-source'}
              title={
                !hasKey
                  ? t("需要先配置 API Key")
                  : t("打开内置源码并新建对话，用聊天告诉 Pilot 你想怎么改造自己")
              }
            >
              {busy === 'self-source' ? (
                <i className="spinner" />
              ) : (
                <SparkIcon width={14} height={14} />
              )}
              {t("和 Pilot 聊源码改造")}</button>
            <button
              type="button"
              className="button ghost small"
              onClick={() => void askBuild()}
              disabled={!personal?.available || !hasKey || personalBusy === 'build'}
              title={
                !hasKey
                  ? t("需要先配置 API Key")
                  : personal?.available
                    ? t("切换到聊天，让 Pilot 按 SELF.md 运行测试并构建个人版")
                    : t("请先打开自身源码工作区")
              }
            >
              {personalBusy === 'build' ? <i className="spinner" /> : <SparkIcon width={14} height={14} />}
              {t("让 Pilot 构建")}</button>
            <button
              type="button"
              className="button ghost small"
              onClick={() => void savePersonal()}
              disabled={!personal?.available || personalBusy === 'save'}
              title={
                personal?.available
                  ? t("把当前源码改动保存为一个可回退的个人版本")
                  : t("请先打开自身源码工作区")
              }
            >
              {personalBusy === 'save' ? <i className="spinner" /> : <DownloadIcon width={14} height={14} />}
              {personalBusy === 'save' ? t("保存中…") : t("保存当前版本")}</button>
          </div>
        </div>

        <SelfSourceSection onError={onError} onChanged={refreshPersonal} />

        {!personal ? (
          <div className="empty-panel compact">
            <FilesIcon width={22} height={22} />
            <strong>{t("正在读取个人版本…")}</strong>
          </div>
        ) : !personal.available ? (
          <div className="empty-panel compact">
            <TerminalIcon width={22} height={22} />
            <strong>{t("还没有个人源码工作区")}</strong>
            <span>{t("先打开自身源码工作区。之后你在聊天里提出的改进，Pilot 会直接写进这份个人源码。")}</span>
            <button type="button" className="button primary small" onClick={() => void openSelfSource()}>
              {t("打开自身源码工作区")}</button>
          </div>
        ) : (
          <>
            <div className="personal-meta">
              <span className="personal-fork">
                {t("个人分支 {v1}", { v1: personal.forkId.slice(0, 8) })}
              </span>
              <span>{t("官方基线 v{v1}", { v1: personal.baseVersion })}</span>
              {personal.provenance && (
                <span
                  className={`personal-provenance ${personal.provenance.closed ? 'ok' : 'open'}`}
                  title={personal.provenance.reason}
                >
                  {personal.provenance.closed ? t("闭环") : t("未闭环")}
                  {' · '}
                  {personal.provenance.revision
                    ? t("基线提交 {v1}", { v1: personal.provenance.revision.slice(0, 8) })
                    : t("基线未绑定提交")}
                </span>
              )}
              <span className={personal.uploadEndpoint ? 'positive' : 'muted'}>
                {personal.uploadEndpoint ? t("官方上传通道已配置") : t("仅生成贡献包")}
              </span>
              <code title={personal.sourcePath}>{personal.sourcePath}</code>
            </div>

            {personal.upgrade.available ? (
              <div
                className={`personal-upgrade${personal.upgrade.requiresManual ? ' manual' : ''}`}
              >
                <div>
                  <strong>
                    {t("官方已升级到 v{v1}", { v1: personal.upgrade.toVersion })}
                  </strong>
                  <span>
                    {personal.upgrade.requiresManual
                      ? t(
                          "你的个人版本基于 v{v1}，但升级前的官方基线没有保存。可以让 Pilot 对照新版官方源码手动迁移，个人改动不会丢失。",
                          { v1: personal.upgrade.fromVersion },
                        )
                      : t(
                          "你的个人版本基于 v{v1}。合并后会同时包含官方更新和你自己的改动；冲突会标出来交给 Pilot 处理。",
                          { v1: personal.upgrade.fromVersion },
                        )}
                  </span>
                </div>
                <button
                  type="button"
                  className="button primary small"
                  onClick={() => void mergeUpgrade()}
                  disabled={personalBusy === 'upgrade'}
                >
                  {personalBusy === 'upgrade' ? (
                    <i className="spinner" />
                  ) : (
                    <RefreshIcon width={14} height={14} />
                  )}
                  {personalBusy === 'upgrade'
                    ? t("合并中…")
                    : personal.upgrade.requiresManual
                      ? t("让 Pilot 迁移")
                      : t("合并官方更新")}
                </button>
              </div>
            ) : null}

            {personal.lastUpgrade && personal.lastUpgrade.validation !== 'passed' ? (
              <div className={`personal-upgrade validation ${personal.lastUpgrade.validation}`}>
                <div>
                  <strong>
                    {personal.lastUpgrade.validation === 'failed'
                      ? t("合并结果未通过检查")
                      : personal.lastUpgrade.validation === 'skipped'
                        ? t("合并结果尚未验证（缺少依赖）")
                        : t("合并结果尚未验证")}
                  </strong>
                  <span>
                    {personal.lastUpgrade.message ??
                      t("文本合并无法发现跨文件逻辑冲突，请运行检查或让 Pilot 审阅。")}
                  </span>
                  {personal.lastUpgrade.output ? (
                    <details className="personal-validation-output">
                      <summary>{t("查看检查输出")}</summary>
                      <pre>{personal.lastUpgrade.output}</pre>
                    </details>
                  ) : null}
                </div>
                <div className="personal-upgrade-actions">
                  <button
                    type="button"
                    className="button primary small"
                    onClick={() => void runValidation()}
                    disabled={Boolean(personalBusy)}
                  >
                    {personalBusy === 'validate' ? (
                      <i className="spinner" />
                    ) : (
                      <RefreshIcon width={14} height={14} />
                    )}
                    {t("运行检查")}
                  </button>
                  <button
                    type="button"
                    className="button ghost small"
                    onClick={() => void fixUpgrade()}
                    disabled={Boolean(personalBusy)}
                  >
                    {t("让 Pilot 修复")}
                  </button>
                  <button
                    type="button"
                    className="button ghost small"
                    onClick={() => void rollbackMerge()}
                    disabled={Boolean(personalBusy)}
                  >
                    {personalBusy === 'rollback' ? <i className="spinner" /> : null}
                    {t("撤销合并")}
                  </button>
                </div>
              </div>
            ) : null}

            {personal.versions.length === 0 ? (
              <div className="empty-panel compact">
                <SparkIcon width={22} height={22} />
                <strong>{t("还没有保存过个人版本")}</strong>
                <span>{t("先在聊天里让 Pilot 改进自己，然后回来点“保存当前版本”。版本会记录改了哪些文件，之后可以恢复。")}</span>
              </div>
            ) : (
              <div className="personal-version-list">
                {personal.versions.slice(0, 8).map((version) => (
                  <article key={version.id} className="profile-card personal-version-card">
                    <div className="profile-card-head">
                      <span className="profile-version small">{version.name}</span>
                      <span className="profile-source">{changeSummary(version.files)}</span>
                      {version.buildPath ? (
                        <span className="active-chip">{t("已构建")}</span>
                      ) : (
                        <span className="retired-chip">{t("待构建")}</span>
                      )}
                      <span className="profile-date">{formatRelative(version.createdAt)}</span>
                    </div>
                    {version.note ? <p className="personal-note">{version.note}</p> : null}
                    {version.buildPath ? (
                      <p className="personal-build" title={version.buildPath}>
                        {t("实验版：{v1}", { v1: version.buildPath })}
                      </p>
                    ) : null}
                    <div className="profile-actions">
                      <button
                        type="button"
                        className="button ghost small"
                        onClick={() => void restorePersonal(version)}
                        disabled={personalBusy === `restore:${version.id}`}
                      >
                        {personalBusy === `restore:${version.id}` ? (
                          <i className="spinner" />
                        ) : (
                          <RefreshIcon width={14} height={14} />
                        )}
                        {t("恢复此版本")}</button>
                      <button
                        type="button"
                        className="button ghost small"
                        onClick={() => void submitPersonal(version)}
                        disabled={personalBusy === `submit:${version.id}`}
                      >
                        {personalBusy === `submit:${version.id}` ? (
                          <i className="spinner" />
                        ) : (
                          <ArrowUpRightIcon width={14} height={14} />
                        )}
                        {t("提交官方")}</button>
                      <span className="profile-active-note">
                        <InfoIcon width={13} height={13} />
                        {t("提交前会检查密钥和危险路径；贡献包只包含这个版本记录的改动。")}
                      </span>
                    </div>
                  </article>
                ))}
                {personal.versions.length > 8 ? (
                  <p className="muted personal-more">
                    {t("另有 {v1} 个较早版本已保留在本地。", { v1: personal.versions.length - 8 })}
                  </p>
                ) : null}
              </div>
            )}

            {personal.contributions.length > 0 ? (
              <div className="personal-contributions">
                <h3>{t("贡献包")}</h3>
                {personal.contributions.slice(0, 6).map((contribution) => (
                  <div key={contribution.id} className="personal-contribution-row">
                    <span className={`contribution-status status-${contribution.status}`}>
                      {contributionStatusLabel(contribution.status)}
                    </span>
                    <div className="personal-contribution-body">
                      <strong>{contribution.note}</strong>
                      <span>
                        {formatRelative(contribution.createdAt)} ·{' '}
                        {(contribution.bytes / 1024).toFixed(1)} KiB
                        {contribution.error ? ` · ${contribution.error}` : ''}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="button ghost small"
                      onClick={() => void revealContribution(contribution)}
                    >
                      {t("打开位置")}</button>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  )
}

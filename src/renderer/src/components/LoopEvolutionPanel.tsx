import { useCallback, useEffect, useState, type ComponentProps } from 'react'
import type { EvolveState } from '../../../core/evolve'
import { t } from '../i18n'
import { CheckIcon, RefreshIcon, SparkIcon, TerminalIcon } from '../icons'
import { formatRelative } from '../ui'
import { SourceEvolutionPanel } from './SourceEvolutionPanel'

type PanelProps = ComponentProps<typeof SourceEvolutionPanel>

/** 候选状态的中文说法；脚本里是英文枚举，这里只负责翻译，不重新判断。 */
const STATUS_LABELS: Record<string, string> = {
  observed: '已观察',
  planned: '已排工单',
  started: '候选树已建',
  guarded: '闸门已过',
  gated: '题库已判',
  reviewed: '待合并',
  'rule-reviewed': '规则层待合并',
  merged: '已合并',
  releasing: '发布中',
  released: '已发布',
  reverted: '已回退',
  rejected: '未通过',
  abandoned: '已放弃',
}

/** 状态徽标色调：只有「能合并/已发布」用绿色，失败用红色，其余中性。 */
const STATUS_TONES: Record<string, string> = {
  gated: 'wait',
  reviewed: 'wait',
  'rule-reviewed': 'wait',
  merged: 'ok',
  released: 'ok',
  rejected: 'warn',
  abandoned: 'warn',
  reverted: 'warn',
}

const ACTION_LABELS: Record<string, string> = {
  start: '跑一轮',
  continue: '继续跑',
  merge: '合并',
  publish: '发布',
  release: '发布',
  pipeline: '开始',
  cancel: '取消',
  revert: '回退',
  escalate: '扩题',
}

/** 流水线一眼能看懂的进度说法：按钮只有三个，进度全在这里。 */
const PHASE_LABELS: Record<string, string> = {
  collecting: '收集素材',
  writing: '写改动',
  judging: '判定优劣',
  waiting: '等你发布',
  done: '已完成',
  failed: '没跑完',
}

const PHASE_TONES: Record<string, string> = {
  collecting: 'wait',
  writing: 'wait',
  judging: 'wait',
  waiting: 'ok',
  done: 'ok',
  failed: 'warn',
}

function messageOf(caught: unknown): string {
  return String(caught instanceof Error ? caught.message : caught).slice(0, 400)
}

/**
 * 「自循环进化」页签：自升级循环的控制面 + 原来的源码进化内容。
 *
 * 循环本身在 `pilot/scripts/evolve-loop.mjs`，主进程的 `createEvolveControls`
 * 是唯一的按工（`window.pilot.evolveAction`），手机和这里点的是同一份实例：
 * 不需要懂阈值、样本量和题库大小，只看「比现在强多少、怎么退」。
 *
 * 源码进化（源码级实验版、个人版本与官方贡献、源码来源）从这里继续往下接，
 * 因为它们回答的是同一个问题——「这套自我升级的代码从哪来、能退到哪」。
 */
export function LoopEvolutionPanel(props: PanelProps) {
  const [state, setState] = useState<EvolveState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async (quiet = false) => {
    try {
      const next = await window.pilot.evolveState()
      setState(next)
      if (!quiet) setError(null)
    } catch (caught) {
      setError(messageOf(caught))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  /**
   * 一轮可能几十分钟，脚本也可能长时间不吐一行：只在「电脑说正在跑」时
   * 每 5 秒拉一次，跑完就停，不在后台空转。
   */
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (state?.running) void load(true)
    }, 5000)
    return () => window.clearInterval(timer)
  }, [state?.running, load])

  const run = async (action: string, params: Record<string, unknown>, hint?: string) => {
    if (busy) return
    setBusy(action)
    setError(null)
    setNote(null)
    try {
      await window.pilot.evolveAction(action, params)
      if (hint) setNote(hint)
      await load(true)
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setBusy(null)
    }
  }

  /** 脏工作区不是死路：先把改动挪进 stash（可恢复），再接着做原来的动作。 */
  const stashThen = async (action: string, params: Record<string, unknown>) => {
    if (busy) return
    setBusy(action)
    setError(null)
    try {
      await window.pilot.evolveAction('worktree', { mode: 'stash' })
      await window.pilot.evolveAction(action, params)
      setNote(t('已把改动挪进暂存，跑完后在这里点「恢复暂存的改动」就能拿回来。'))
      await load(true)
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setBusy(null)
    }
  }

  /**
   * 「开始」：一条链路跑完「收集素材 → 整理提案 → 隔离候选 → 写改动 → 判定优劣」。
   * 进度靠 evolve.changed 推过来，人只看这儿的节点不动手。
   */
  const startRound = () =>
    run(
      'pipeline',
      {},
      t('已开始：正在搜集素材、排提案并隔离候选，进度会在这里一步步往前走。'),
    )

  /**
   * 「发布」：合进主分支 + 打包上传是一件事，不给两个按钮。
   * 脏工作区不是死路：先把改动挪进 stash（可恢复），再接着合并发布。
   */
  const askRelease = (candidateId: string) => {
    const dirty = state?.worktree.clean === false
    const message = dirty
      ? t(
          '发布这次升级？\n\n主工作区有未提交改动：会先把它们挪进 git stash，再合并进主分支并打包上传安装包，几分钟到十几分钟。发完在这里点「恢复暂存的改动」就能拿回来。',
        )
      : t(
          '发布这次升级？\n\n会把这个候选合进主分支，然后打包并上传安装包，几分钟到十几分钟。发布后版本号 +1，用版本对照里的「回退」能撤。',
        )
    if (!window.confirm(message)) return
    if (dirty) {
      void stashThen('release', { id: candidateId })
      return
    }
    void run('release', { id: candidateId }, t('已合进主分支并开始打包发布，进度看上面的输出。'))
  }

  /**
   * 「取消」：放弃这一轮升级。
   * 只删这一轮自己的候选工作树与 pilot-日期 分支，主分支一点不动。
   */
  const askCancel = (candidateId: string) => {
    if (
      !window.confirm(
        t('放弃这次升级？\n\n会删掉这一轮的候选工作树和 pilot-日期 分支，改动不会进入主分支，也不会发布。'),
      )
    ) {
      return
    }
    void run('cancel', { id: candidateId }, t('已放弃这一轮升级。'))
  }

  const askRevertVersion = (version: string, candidateId: string) => {
    if (!candidateId) {
      setError(t('这行是老记录，没有候选 id，只能在电脑上回退。'))
      return
    }
    if (
      !window.confirm(
        t('回退到 {v1} 之前？\n\n会撤掉版本 {v1} 对应的那一次合并，之后的版本号 +1 重发才能真正换回。', {
          v1: version,
        }),
      )
    ) {
      return
    }
    void run('revert', { id: candidateId }, t('已回退版本 {v1} 的合并。', { v1: version }))
  }

  const candidates = state?.candidates ?? []
  const versions = state?.versions ?? []
  const dirty = state?.worktree.dirty ?? []
  const stashes = state?.worktree.stashes ?? []
  const running = Boolean(state?.running)
  const disabled = busy !== null || running
  const tail = state?.lastRun?.tail ?? []
  const pipeline = state?.pipeline ?? null
  /**
   * 「发布 / 取消」作用在哪个候选上：流水线记下的那个优先，否则取最近一个还能动的。
   * 不在界面上让用户选候选，所以这两个按钮必须自己知道目标。
   */
  const active =
    candidates.find((item) => item.id === pipeline?.candidateId) ??
    candidates.find((item) => !['reverted', 'abandoned', 'released'].includes(item.status)) ??
    null
  const activeId = active?.id ?? ''
  // 分支名由脚本写入（`pilot-YYYYMMDD`）；只有脚本改造前建的老候选才按旧规则补。
  const activeBranch = active?.branch || (active ? `evolve/${active.id}` : '')
  const sourceNote = state?.source?.note
    ? state.source.note
    : state?.source?.ready && state.source.deps && state.source.deps !== 'ready'
      ? t('源码已就绪，正在装题库要用的依赖，装好前跑题库会失败。')
      : ''

  return (
    <div className="evolution-loop">
      <section className="evolution-section system-evolution">
        <div className="evolution-section-head">
          <div>
            <h2>{t("自升级循环")}</h2>
            <p>
              {t(
                '观察 → 工单 → 隔离候选 → 闸门 → 合并 → 发布。循环在你这台电脑上跑，这里只按按钮和看结果。',
              )}
            </p>
          </div>
          <div className="section-actions">
            <button
              type="button"
              className="button ghost small"
              onClick={() => void load()}
              disabled={busy !== null}
            >
              <RefreshIcon width={14} height={14} />
              {t("刷新")}
            </button>
            <button
              type="button"
              className="button primary small"
              onClick={() => void startRound()}
              disabled={disabled || !state?.available}
            >
              {busy === 'pipeline' ? <i className="spinner" /> : <SparkIcon width={14} height={14} />}
              {t("开始")}
            </button>
            <button
              type="button"
              className="button small"
              onClick={() => askRelease(activeId)}
              disabled={disabled || !activeId}
            >
              {t("发布")}
            </button>
            <button
              type="button"
              className="button ghost small danger"
              onClick={() => askCancel(activeId)}
              disabled={disabled || !activeId}
            >
              {t("取消")}
            </button>
          </div>
        </div>

        <p className="muted loop-hint">
          {t(
            '只有三个按钮：「开始」自己跑完收集素材 → 排提案 → 隔离候选 → 写改动 → 判定优劣；跑完给你发邮件，候选落在 pilot-日期 分支上随时可看；「发布」合并提交并打包发布，「取消」放弃这一轮。阈值、题库大小、样本数都由 Pilot 自己定，你不用管。',
          )}
        </p>

        {error ? (
          <div className="loop-note warn">{error}</div>
        ) : note ? (
          <div className="loop-note ok">
            <CheckIcon width={13} height={13} />
            {note}
          </div>
        ) : null}

        {state && !state.available ? (
          <div className="loop-note warn">
            {sourceNote ||
              t(
                '这台电脑还没有自升级源码，已自动开始准备（第一次要几分钟）。准备好后按钮会自己变可用，不用去电脑敲命令。',
              )}
          </div>
        ) : null}

        {pipeline ? (
          <div className={`loop-card pipeline ${pipeline.phase}`}>
            <div className="loop-card-head">
              <strong>{t("这一轮的进度")}</strong>
              <span className={`loop-badge ${PHASE_TONES[pipeline.phase] ?? 'wait'}`}>
                {t(PHASE_LABELS[pipeline.phase] ?? pipeline.phase)}
              </span>
            </div>
            <ol className="loop-stages">
              {pipeline.stages.map((stage) => (
                <li key={stage.key} className={`loop-stage ${stage.status}`}>
                  <i className="loop-stage-dot" />
                  <span>{t(stage.label)}</span>
                </li>
              ))}
            </ol>
            <p className="muted loop-hint">{pipeline.note}</p>
            {activeBranch ? (
              <p className="loop-branch muted">
                {t("改动落在分支 {v1}：不发布也不会丢，随时能看。", { v1: activeBranch })}
              </p>
            ) : null}
            {pipeline.sources.length ? (
              <div className="loop-sources">
                <span className="loop-score-title">{t("提案素材来源")}</span>
                <div className="loop-source-list">
                  {pipeline.sources.map((source) => (
                    <span key={source.label} className="loop-source">
                      <strong>{t(source.label)}</strong>
                      {source.detail}
                      {source.samples.length ? <em>{source.samples.join('、')}</em> : null}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {state?.running ? (
          <div className="loop-card running">
            <div className="loop-card-head">
              <strong>{t("正在跑：{v1}", { v1: t(ACTION_LABELS[state.running] ?? state.running) })}</strong>
              <i className="spinner" />
            </div>
            <pre className="loop-tail">{tail.slice(-40).join('\n') || t('还没有输出…')}</pre>
            <p className="muted loop-hint">{t('可以去做别的，跑完候选会自己出现在列表里。')}</p>
          </div>
        ) : state?.lastRun ? (
          <div className="loop-card">
            <div className="loop-card-head">
              <strong>
                {t("上一次：{v1}", {
                  v1: t(ACTION_LABELS[state.lastRun.action] ?? state.lastRun.action),
                })}
              </strong>
              <span className={`loop-badge ${state.lastRun.code === 0 ? 'ok' : 'warn'}`}>
                {state.lastRun.code === 0
                  ? t("成功")
                  : t("退出码 {v1}", { v1: state.lastRun.code ?? '?' })}
              </span>
            </div>
            <pre className="loop-tail short">{tail.slice(-20).join('\n') || t('没有输出')}</pre>
          </div>
        ) : null}

        {state?.worktree.clean === false && dirty.length ? (
          <div className="loop-note warn">
            <div>
              {t(
                '电脑上的主工作区有未提交改动，合并与发布会被挡下（会把它们混进同一个提交）。在这里就能处理：先把改动挪开，再合并。',
              )}
            </div>
            <ul className="loop-dirty-list">
              {dirty.map((line) => (
                <li key={line}>
                  <code>{line}</code>
                </li>
              ))}
            </ul>
            <div className="profile-actions">
              <button
                type="button"
                className="button ghost small"
                disabled={busy !== null}
                onClick={() =>
                  void run(
                    'worktree',
                    { mode: 'stash' },
                    t('已把改动挪进暂存，跑完后点「恢复暂存的改动」就能拿回来。'),
                  )
                }
              >
                {t("暂存起来")}
              </button>
              <button
                type="button"
                className="button ghost small"
                disabled={busy !== null}
                onClick={() => {
                  if (
                    !window.confirm(
                      t(
                        '把主工作区的未提交改动收成一个普通提交？\n\n提交消息以 pilot: 开头，之后合并与发布就不会再被挡。',
                      ),
                    )
                  ) {
                    return
                  }
                  void run('worktree', { mode: 'commit' }, t('已把这批改动收成一个提交。'))
                }}
              >
                {t("收成一个提交")}
              </button>
            </div>
            <p className="muted loop-hint">
              {t('「暂存起来」不会丢东西：合并或发布跑完后点下面的「恢复暂存的改动」，改动就回到原样。')}
            </p>
          </div>
        ) : null}

        {stashes.length ? (
          <div className="loop-note">
            <div>{t("主工作区压着 {v1} 份暂存（合并前挪开的改动）。", { v1: stashes.length })}</div>
            <ul className="loop-dirty-list">
              {stashes.map((line) => (
                <li key={line}>
                  <code>{line}</code>
                </li>
              ))}
            </ul>
            <div className="profile-actions">
              <button
                type="button"
                className="button ghost small"
                disabled={busy !== null}
                onClick={() => {
                  if (
                    !window.confirm(
                      t('把之前挪开的改动放回主工作区？\n\n若与合并后的代码冲突，改动仍留在暂存里，不会丢。'),
                    )
                  ) {
                    return
                  }
                  void run('worktree', { mode: 'pop' }, t('已把暂存的改动放回主工作区。'))
                }}
              >
                {t("恢复暂存的改动")}
              </button>
            </div>
          </div>
        ) : null}

        <div className="loop-card">
          <div className="loop-card-head">
            <strong>{t("候选")}</strong>
            <span className="muted loop-hint">
              {t("按钮能否点由脚本的迁移表决定，不可用时下面会说明还缺哪一步。")}
            </span>
          </div>
          {!candidates.length ? (
            <p className="muted loop-empty">
              {t("还没有候选。点「开始一轮」，脚本会按信号表自己挑一个靶子。")}
            </p>
          ) : (
            <div className="loop-candidates">
              {candidates.map((item) => (
                <article key={item.id} className="loop-candidate">
                  <div className="loop-candidate-top">
                    <code className="loop-candidate-id">{item.id}</code>
                    <span className={`loop-badge ${STATUS_TONES[item.status] ?? 'muted'}`}>
                      {t(STATUS_LABELS[item.status] ?? item.status)}
                    </span>
                  </div>
                  {item.title ? <strong className="loop-candidate-title">{item.title}</strong> : null}
                  <div className="loop-candidate-meta">
                    <span>{item.layer === 'code' ? t("代码层") : t("规则层")}</span>
                    {item.gateVerdict ? (
                      <span>
                        {item.gateVerdict === 'accept'
                          ? t("已判比现在强")
                          : item.gateVerdict === 'hold'
                            ? t("没分出高低")
                            : t("未通过")}
                        {item.healthVerified ? '' : t("（健康未验）")}
                      </span>
                    ) : (
                      <span>{item.layer === 'code' ? '' : t("不走题库")}</span>
                    )}
                    {item.updatedAt ? <span>{formatRelative(item.updatedAt)}</span> : null}
                  </div>
                  {item.guardBlocks?.length ? (
                    <p className="loop-block">
                      {t("拦截")}：{item.guardBlocks.slice(0, 2).join('；')}
                    </p>
                  ) : null}

                  {item.sources?.length ? (
                    <div className="loop-scores">
                      <span className="loop-score-title">{t("改进素材来源")}</span>
                      {item.sources.map((source, index) => (
                        <div key={`${item.id}-source-${index}`} className="loop-score-row">
                          <span className="loop-score-label">{source.label}</span>
                          <span className="loop-score-value">{source.detail}</span>
                          {source.samples?.slice(0, 3).map((sample) => (
                            <code key={sample} className="loop-score-sample">
                              {sample}
                            </code>
                          ))}
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {item.compare ? (
                    <div className="loop-scores">
                      <span className="loop-score-title">{t("与现有版本对比")}</span>
                      <div className="loop-score-row">
                        <span className="loop-score-label">{t("通用题通过率")}</span>
                        <span className="loop-score-value">
                          {`${Math.round(item.compare.beforeRate * 100)}% → ${Math.round(
                            item.compare.afterRate * 100,
                          )}%（${
                            item.compare.afterRate > item.compare.beforeRate
                              ? `+${Math.round((item.compare.afterRate - item.compare.beforeRate) * 100)}`
                              : item.compare.afterRate < item.compare.beforeRate
                                ? String(Math.round((item.compare.afterRate - item.compare.beforeRate) * 100))
                                : t("持平")
                          }）`}
                        </span>
                      </div>
                      {item.compare.gained.length ? (
                        <span className="loop-score-sample gain">
                          {t("由败转胜：")}
                          {item.compare.gained.join('、')}
                        </span>
                      ) : null}
                      {item.compare.regressed.length ? (
                        <span className="loop-score-sample lose">
                          {t("由胜转败：")}
                          {item.compare.regressed.join('、')}
                        </span>
                      ) : null}
                    </div>
                  ) : null}

                  {item.specific ? (
                    <div className="loop-scores">
                      <span className="loop-score-title">{t("针对性题（只对本改动有效）")}</span>
                      <div className="loop-score-row">
                        <span className="loop-score-label">{t("证明改动生效")}</span>
                        <span className="loop-score-value">
                          {t("{v1}/{v2} 通过，其中 {v3} 道在旧代码上不成立", {
                            v1: item.specific.passed,
                            v2: item.specific.total,
                            v3: item.specific.proven.length,
                          })}
                        </span>
                      </div>
                      {item.specific.proven.length ? (
                        <span className="loop-score-sample gain">
                          {item.specific.proven.join('、')}
                        </span>
                      ) : null}
                      {item.specific.failed.length ? (
                        <span className="loop-score-sample lose">
                          {t("未过：")}
                          {item.specific.failed.join('、')}
                        </span>
                      ) : null}
                    </div>
                  ) : null}

                  {item.effect ? (
                    <p className="muted loop-hint">
                      {t("预期效果：")}
                      {item.effect}
                    </p>
                  ) : null}

                  <div className="profile-actions">
                    {item.id === activeId ? (
                      <>
                        <button
                          type="button"
                          className="button primary small"
                          disabled={disabled}
                          onClick={() => askRelease(item.id)}
                        >
                          {t("发布")}
                        </button>
                        <button
                          type="button"
                          className="button ghost small danger"
                          disabled={disabled}
                          onClick={() => askCancel(item.id)}
                        >
                          {t("取消")}
                        </button>
                      </>
                    ) : null}
                    {item.canRevert ? (
                      <button
                        type="button"
                        className="button ghost small danger"
                        disabled={disabled}
                        onClick={() => askCancel(item.id)}
                      >
                        {t("放弃这个候选")}
                      </button>
                    ) : null}
                  </div>

                  {item.canMerge ? (
                    <p className="muted loop-hint">
                      {t("已判比现在强且健康已验证：点上面的「发布」会把它带到主分支并打包发布。")}
                    </p>
                  ) : item.status === 'guarded' ? (
                    <>
                      <p className="muted loop-hint">
                        {item.holdHint
                          ? t(item.holdHint)
                          : t("还没有判高低，等这一轮自己跑完就会填上。")}
                      </p>
                      {item.escalation?.verdict === 'blocked' && item.escalation.why ? (
                        <p className="muted loop-hint">{item.escalation.why}</p>
                      ) : null}
                      {item.escalation?.verdict === 'running' && item.escalation.stop ? (
                        <p className="muted loop-hint">{item.escalation.stop}</p>
                      ) : null}
                      {item.escalation &&
                      item.escalation.verdict !== 'blocked' &&
                      item.escalation.verdict !== 'running' &&
                      item.escalation.stop ? (
                        <p className="muted loop-hint">
                          {t("{v1} × {v2}：{v3}", {
                            v1: item.escalation.suite,
                            v2: item.escalation.repeat,
                            v3: item.escalation.stop,
                          })}
                        </p>
                      ) : null}
                    </>
                  ) : item.status === 'started' || item.status === 'planned' ? (
                    <p className="muted loop-hint">{t("候选树还没有改动，等「开始」这一链自己走到写改动。")}</p>
                  ) : null}
                </article>
              ))}
            </div>
          )}
        </div>

        <div className="loop-card">
          <div className="loop-card-head">
            <strong>{t("版本对照")}</strong>
            <span className="muted loop-hint">
              {t("每次确认发布后自动留一行。想退回哪个版本，点那一行的「回退」。")}
            </span>
          </div>
          {!versions.length ? (
            <p className="muted loop-empty">
              {t("还没有发布过改进版本。确认发布后这里会出现第一行。")}
            </p>
          ) : (
            <div className="loop-versions">
              {versions.map((item) => (
                <div key={`${item.version}-${item.date}`} className="loop-version">
                  <div className="loop-candidate-top">
                    <strong>{item.version}</strong>
                    <span className="loop-badge ok">{item.date}</span>
                  </div>
                  {item.title ? <span className="loop-candidate-title">{item.title}</span> : null}
                  <div className="loop-candidate-meta">
                    {item.general ? (
                      <span>
                        {t("通用题")} {item.general}
                      </span>
                    ) : null}
                    {item.specific ? (
                      <span>
                        {t("特异性题")} {item.specific}
                      </span>
                    ) : null}
                  </div>
                  <div className="profile-actions">
                    <button
                      type="button"
                      className="button ghost small danger"
                      disabled={disabled}
                      onClick={() => askRevertVersion(item.version, item.candidateId)}
                    >
                      {t("回退")}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {state && !state.root ? (
          <p className="muted loop-hint">
            <TerminalIcon width={13} height={13} /> {t("还没有定位到自升级源码目录。")}
          </p>
        ) : null}
      </section>

      <SourceEvolutionPanel {...props} />
    </div>
  )
}

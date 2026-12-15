import type { BatchItem, BatchPlan, BatchStatus } from '../../../../shared/types'
import { batchProgress } from '../../../../shared/batches'
import { CheckIcon, ChevronIcon, LayersIcon, XIcon } from '../../icons'
import { t } from '../../i18n'

/**
 * 分批计划的终态快照，挂在分批链最后一批的结果下面。
 *
 * 与「本轮计划」（`TurnPlan`）同一位置、同一外框：复用 `.turn-plan` 的折叠
 * 外观与 `.plan-items` 的列表，因此这里不新造间距与字号。
 *
 * 数据来源不同：计划是一次 run 里的分步，run 收尾就能写；分批跨多个 run，
 * 一轮结束时只知道这一批的结局，所以由主进程在链停住之后补写到结果消息上
 * （`runner.attachBatchSnapshot`）。拿到的是一份终态快照，不是实时面板——
 * 实时进度在输入框上方的分批面板里。
 */
export function TurnBatches({ plan }: { plan: BatchPlan }) {
  const progress = batchProgress(plan)
  const failed = plan.items.find((item) => item.status === 'failed')
  return (
    <details className="turn-plan turn-batches">
      <summary>
        <span className="plan-badge">
          <LayersIcon width={12} height={12} />
          {t("本轮分批")}
        </span>
        <span className="plan-goal">{headline(plan, failed, progress.pending)}</span>
        <span className="plan-progress">
          {progress.finished}/{progress.total}
        </span>
        <span className="turn-plan-toggle">{t("查看")}</span>
        <ChevronIcon width={13} height={13} className="plan-chevron" />
      </summary>
      <ol className="plan-items turn-batch-items">
        {plan.items.map((item) => (
          <li key={item.id} className={`plan-item ${STATUS_CLASS[item.status]}`}>
            <span className="plan-check">
              {item.status === 'done' ? (
                <CheckIcon width={11} height={11} />
              ) : item.status === 'failed' ? (
                <XIcon width={11} height={11} />
              ) : (
                <i className="plan-circle" />
              )}
            </span>
            <span>
              {item.index}. {item.title}
            </span>
            <span className="turn-batch-state">{statusText(item.status)}</span>
          </li>
        ))}
      </ol>
    </details>
  )
}

/**
 * 一行说明这一批链停在哪：摘要里的数字只说「跑完几批」，停住的原因要看这里。
 * 三种停法各一句，不再拼数字——批次序号已经在列表里。
 */
function headline(plan: BatchPlan, failed: BatchItem | undefined, pending: number): string {
  if (failed) return t("第 {index} 批失败，链已停下", { index: failed.index })
  if (pending > 0) return t("分批链已停下，还有 {count} 批没跑", { count: pending })
  return t("分批全部结束")
}

const STATUS_CLASS: Record<BatchStatus, string> = {
  pending: 'is-pending',
  running: 'is-in_progress',
  done: 'is-done',
  failed: 'is-failed',
  skipped: 'is-skipped',
}

function statusText(status: BatchStatus): string {
  if (status === 'done') return t("已完成")
  if (status === 'failed') return t("失败")
  if (status === 'skipped') return t("已跳过")
  if (status === 'running') return t("进行中")
  return t("待跑")
}

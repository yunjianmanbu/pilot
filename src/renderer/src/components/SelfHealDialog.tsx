import { useEffect, useState } from 'react'
import { SELF_HEAL_STATUS_TEXT, type SelfHealRecord } from '../../../shared/self-heal'
import { t } from '../i18n'
import { XIcon } from '../icons'
import { useEscapeClose } from './useEscapeClose'

/**
 * 自愈确认弹框。
 *
 * 失败发生后主进程已经做完了诊断（哪一类、先做什么、看哪些文件），这里只负责
 * 把三件事摆清楚让人决定：**上一轮为什么失败、准备怎么修、改完怎么证明**。
 * 「修复」开的是一个普通编码会话，改动仍然走沙箱、审批和回退点，所以可以放心点；
 * 「忽略」会记下来，十分钟内不再拿同一条错误打扰人。
 */
export function SelfHealDialog({
  record,
  onConfirm,
  onDecline,
  onClose,
}: {
  record: SelfHealRecord
  onConfirm: () => Promise<void>
  onDecline: () => Promise<void>
  onClose: () => void
}) {
  const [working, setWorking] = useState<'confirm' | 'decline' | ''>('')
  const [error, setError] = useState('')

  useEscapeClose(onClose, working === '')

  // 换一条提案时把上一次的失败提示清掉，避免把旧错误当成本条的结论。
  useEffect(() => {
    setError('')
    setWorking('')
  }, [record.id])

  const run = async (action: 'confirm' | 'decline', fn: () => Promise<void>) => {
    setWorking(action)
    setError('')
    try {
      await fn()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setWorking('')
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal self-heal-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("自愈提案")}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <h2>{t("这一轮失败了，要不要自动修？")}</h2>
            <p>
              {t("确认后 Pilot 会在这个工作区开一个修复会话：自己改代码、自己重跑验证。")}
              {t("改动照常走沙箱、审批与回退点，不提交、不发布。")}
            </p>
          </div>
          <button type="button" className="modal-close" onClick={onClose} aria-label={t("关闭")}>
            <XIcon width={17} height={17} />
          </button>
        </div>

        <div className="modal-body self-heal-body">
          <dl className="self-heal-facts">
            <div>
              <dt>{t("工作区")}</dt>
              <dd title={record.workspacePath}>{record.workspace}</dd>
            </div>
            <div>
              <dt>{t("失败类型")}</dt>
              <dd>{record.kind}</dd>
            </div>
            <div>
              <dt>{t("状态")}</dt>
              <dd>{SELF_HEAL_STATUS_TEXT[record.status]}</dd>
            </div>
          </dl>

          <section className="self-heal-section">
            <h3>{t("失败原文")}</h3>
            <pre className="self-heal-code">{record.error || t("（没有错误信息）")}</pre>
          </section>

          <section className="self-heal-section">
            <h3>{t("诊断")}</h3>
            <p>{record.diagnose}</p>
            {record.files.length > 0 ? (
              <p className="settings-hint">
                {t("建议先看：{v1}", { v1: record.files.join("、") })}
              </p>
            ) : null}
          </section>

          <section className="self-heal-section">
            <h3>{t("修复步骤")}</h3>
            <ol className="self-heal-plan">
              {record.plan.map((step, index) => (
                <li key={`${index}-${step.slice(0, 24)}`}>{step}</li>
              ))}
            </ol>
          </section>

          {record.evidence.length > 0 ? (
            <section className="self-heal-section">
              <h3>{t("失败的工具调用")}</h3>
              <ul className="self-heal-evidence">
                {record.evidence.map((item, index) => (
                  <li key={`${index}-${item.slice(0, 24)}`}>{item}</li>
                ))}
              </ul>
            </section>
          ) : null}

          {error ? <p className="settings-error">{error}</p> : null}
        </div>

        <div className="modal-foot">
          <button
            type="button"
            className="button ghost"
            onClick={() => void run('decline', onDecline)}
            disabled={working !== ''}
          >
            {working === 'decline' ? <i className="spinner" /> : null}
            {t("忽略这条")}
          </button>
          <button
            type="button"
            className="button primary"
            onClick={() => void run('confirm', onConfirm)}
            disabled={working !== ''}
          >
            {working === 'confirm' ? <i className="spinner" /> : null}
            {t("开始修复")}
          </button>
        </div>
      </div>
    </div>
  )
}

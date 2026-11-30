import { t } from '../i18n'
import { XIcon } from '../icons'
import { useEscapeClose } from './useEscapeClose'

/**
 * Confirmation for deleting a user instruction.
 *
 * The transcript is a timeline: an answer only makes sense under the
 * instruction it replied to, so the main process drops the instruction and
 * every message generated after it. The dialog says that in numbers before
 * anything is removed, because the rewrite is permanent: the removed turns are
 * not archived anywhere, so there is nothing to restore from.
 *
 * The cancel button keeps the initial focus on purpose. Deleting is the
 * irreversible half of the pair, so a stray Enter must not reach it.
 */
export function DeleteInstructionDialog({
  preview,
  removing,
  busy,
  onCancel,
  onConfirm,
}: {
  /** The instruction text, already trimmed and shortened by the caller. */
  preview: string
  /** Messages after this instruction that go away with it. */
  removing: number
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  useEscapeClose(onCancel, !busy)

  return (
    <div className="modal-backdrop" onMouseDown={busy ? undefined : onCancel}>
      <div
        className="modal delete-instruction-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('删除这条指令？')}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <h2>
              <XIcon width={17} height={17} /> {t('删除这条指令？')}
            </h2>
            <p>{t('这条指令之后的所有生成结果会一并删除。')}</p>
          </div>
          <button
            type="button"
            className="modal-close"
            onClick={onCancel}
            disabled={busy}
            aria-label={t('关闭')}
          >
            <XIcon width={17} height={17} />
          </button>
        </div>
        <div className="modal-body">
          {preview ? (
            <blockquote className="delete-instruction-quote">{preview}</blockquote>
          ) : null}
          <p className="delete-instruction-warning">
            {removing > 0
              ? t('确认后会删除这条指令和它之后的 {v1} 条消息，删除后无法恢复。', {
                  v1: removing,
                })
              : t('确认后这条指令会被删除，无法恢复。')}
          </p>
        </div>
        <div className="modal-footer">
          <span className="settings-note">
            {t('工作区文件和检查点不会被删除。')}
          </span>
          <div className="modal-actions">
            <button
              type="button"
              className="button ghost"
              onClick={onCancel}
              disabled={busy}
              autoFocus
            >
              {t('取消')}
            </button>
            <button
              type="button"
              className="button danger"
              onClick={onConfirm}
              disabled={busy}
            >
              {busy ? t('删除中…') : t('删除')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

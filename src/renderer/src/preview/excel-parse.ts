/** Browser lifetime for the isolated spreadsheet parser. */
import ExcelWorker from './excel-worker?worker&inline'
import {
  EXCEL_UNSUPPORTED_FEATURES,
  ExcelPreviewError,
  type ExcelLimits,
  type ExcelPreview,
} from './xlsx'

/**
 * Parse workbook bytes in a disposable Worker, copying the retained preview.
 * @param bytes - Complete workbook bytes, as read from the file.
 * @param limits - File, matrix and elapsed-time limits.
 * @param signal - The preview body's lifetime; aborting terminates the Worker.
 * @returns Sheets ready for a read-only FortuneSheet workbook.
 */
export function parseExcel(
  bytes: ArrayBuffer,
  limits: ExcelLimits,
  signal: AbortSignal,
): Promise<ExcelPreview> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Excel preview closed', 'AbortError'))
  }
  if (bytes.byteLength > limits.maxBytes) {
    return Promise.reject(new ExcelPreviewError('too-large'))
  }
  return new Promise((resolve, reject) => {
    let worker: Worker
    try {
      worker = new ExcelWorker()
    } catch (error) {
      reject(new ExcelPreviewError('invalid', { cause: error }))
      return
    }
    const finish = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      worker.onmessage = null
      worker.onerror = null
      worker.onmessageerror = null
      worker.terminate()
    }
    const abort = (): void => {
      finish()
      reject(new DOMException('Excel preview closed', 'AbortError'))
    }
    const fail = (): void => {
      finish()
      reject(new ExcelPreviewError('invalid'))
    }
    const timer = setTimeout(() => {
      finish()
      reject(new ExcelPreviewError('timeout'))
    }, limits.timeoutMs)
    worker.onerror = fail
    worker.onmessageerror = fail
    worker.onmessage = (event: MessageEvent<unknown>) => {
      const message = event.data
      if (typeof message !== 'object' || message === null || !('ok' in message)) {
        fail()
        return
      }
      const reply = message as { ok?: unknown; value?: unknown; code?: unknown }
      if (reply.ok === true && validPreview(reply.value)) {
        finish()
        resolve(reply.value)
      } else if (
        reply.ok === false &&
        (reply.code === 'invalid' || reply.code === 'too-large' || reply.code === 'timeout')
      ) {
        finish()
        reject(new ExcelPreviewError(reply.code))
      } else fail()
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const copy = new Uint8Array(bytes.slice(0))
      worker.postMessage({ bytes: copy.buffer, limits }, [copy.buffer])
    } catch (error) {
      finish()
      reject(new ExcelPreviewError('invalid', { cause: error }))
    }
  })
}

/** The Worker is a separate realm: verify what it sent before trusting it. */
function validPreview(value: unknown): value is ExcelPreview {
  if (typeof value !== 'object' || value === null) return false
  const preview = value as Partial<ExcelPreview>
  return (
    typeof preview.missingResults === 'number' &&
    Number.isSafeInteger(preview.missingResults) &&
    preview.missingResults >= 0 &&
    Array.isArray(preview.unsupportedFeatures) &&
    preview.unsupportedFeatures.every((feature) =>
      EXCEL_UNSUPPORTED_FEATURES.some((known) => known === feature),
    ) &&
    Array.isArray(preview.sheets) &&
    preview.sheets.length > 0 &&
    preview.sheets.every(
      (sheet) =>
        typeof sheet === 'object' &&
        sheet !== null &&
        typeof (sheet as { name?: unknown }).name === 'string' &&
        Array.isArray((sheet as { celldata?: unknown }).celldata),
    )
  )
}

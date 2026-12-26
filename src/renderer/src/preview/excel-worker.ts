/**
 * One workbook per disposable parser Worker.
 *
 * ExcelJS allocates the whole worksheet matrix up front, so parsing runs off
 * the render thread: a 2000-row sheet no longer freezes the window while the
 * grid appears, and a runaway file is terminated by the caller's timeout.
 * Formulas and external links are never evaluated.
 */
import { ExcelPreviewError, parseXlsx, type ExcelLimits } from './xlsx'

interface ParseRequest {
  bytes: ArrayBuffer
  limits: ExcelLimits
}

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ParseRequest>) => void) | null
  postMessage: (message: unknown) => void
}

scope.onmessage = (event: MessageEvent<ParseRequest>) => {
  void parseXlsx(new Uint8Array(event.data.bytes), event.data.limits).then(
    (value) => {
      scope.postMessage({ ok: true, value })
    },
    (error: unknown) => {
      scope.postMessage({
        ok: false,
        code: error instanceof ExcelPreviewError ? error.code : 'invalid',
      })
    },
  )
}

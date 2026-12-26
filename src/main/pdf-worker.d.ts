// pdfjs-dist 的 worker 模块只有 .mjs、没有类型声明；这里只用于 import 副作用
// （把 WorkerMessageHandler 挂到 globalThis.pdfjsWorker），补一个最小声明。
declare module 'pdfjs-dist/legacy/build/pdf.worker.mjs' {
  export const WorkerMessageHandler: unknown
}

/**
 * `mammoth` 只发布 JavaScript 构建（浏览器包和 Node 包），没有任何 `.d.ts`，
 * 所以用到的三个入口在这里声明，而不是去装不存在的 `@types/mammoth`。
 * 渲染进程的 `preview/docx.ts` 与主进程的 `office-text.ts` 共用这份声明；
 * 改动时只描述真正调用到的这几个方法。
 */
declare module 'mammoth' {
  export interface DocumentInput {
    arrayBuffer?: ArrayBuffer
    buffer?: Uint8Array
    path?: string
  }

  export interface ConversionMessage {
    type?: string
    message: string
  }

  export interface ConversionResult {
    value: string
    messages: ConversionMessage[]
  }

  export interface ConversionOptions {
    styleMap?: string[]
    includeDefaultStyleMap?: boolean
    convertImage?: unknown
    ignoreEmptyParagraphs?: boolean
  }

  const mammoth: {
    convertToHtml(input: DocumentInput, options?: ConversionOptions): Promise<ConversionResult>
    convertToMarkdown(input: DocumentInput, options?: ConversionOptions): Promise<ConversionResult>
    extractRawText(input: DocumentInput): Promise<ConversionResult>
  }

  export default mammoth
}

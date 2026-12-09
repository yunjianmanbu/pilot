import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { diagramThemeFor, describeDiagramFailure, nextDiagramId, sanitizeSvg, svgNaturalWidth, tailTrimCandidates } from '../diagram'
import { t } from '../i18n'

/**
 * 一块 mermaid 图的画布。
 *
 * 三件只在真实浏览器里才成立的事，都收在这里：
 * 1. **按需加载**：mermaid 单独一个 chunk，首屏不为它付下载代价；只有真的出现
 *    图表时才 `import('mermaid')`。文档窗口与会话共用同一份缓存。
 * 2. **跟主题走**：图的语言表（`initialize`）是全局的，主题变了要重新 init 并
 *    重画，否则浅色界面里留着深色图。
 * 3. **不可信输入**：源码来自模型输出，注入前过 `sanitizeSvg`。
 *
 * 画不出来时不做任何兜底渲染，只把原因交给调用方——调用方手里有原始代码块，
 * 退回去给用户看源码比在页面里留一块红字更合适。
 *
 * 尺寸上有一条必须守住的线：SVG 是矢量，放大不会糊，糊的只会是「太小」。所以图
 * 默认铺满栏宽，点一下再换成整窗预览——不这样做，mermaid 按固有宽度写进 svg 的
 * 内联 `max-width` 会把一张一百多节点的图压成巴掌大，字小到读不出来。
 */

type Status = 'loading' | 'ready' | 'failed'

export type DiagramCanvasProps = {
  code: string
  /** 解析或渲染失败时调用，参数是给用户看的一句话。 */
  onFailed?: (reason: string) => void
}

/** mermaid 只初始化一次；主题换了才重配，避免多张图互相覆盖配置。 */
let initializedTheme: string | null = null

/** 当前界面主题：`data-theme` 由 App 写在 `<html>` 上，文档窗口同样。 */
function readTheme(): string {
  if (typeof document === 'undefined') return 'dark'
  return document.documentElement.dataset['theme'] ?? 'dark'
}

function useInterfaceTheme(): string {
  const [theme, setTheme] = useState<string>(readTheme)
  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => setTheme(readTheme()))
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
    // 挂载与首次设置之间主题可能已经改过，补读一次。
    setTheme(readTheme())
    return () => observer.disconnect()
  }, [])
  return theme
}

function messageOf(error: unknown, source: string): string {
  const { line, cause } = describeDiagramFailure(error, source)
  // 能落到具体行时，告诉用户那一行该改什么，而不是念语法生成器的期望列表。
  if (line !== null && cause === 'unquoted-paren') {
    return t('第 {line} 行的节点文字里有未加引号的括号，用双引号包起来即可，例如 A["说明(补充)"]', {
      line,
    })
  }
  if (line !== null && cause === 'unquoted-pipe') {
    return t('第 {line} 行的节点文字里有未加引号的竖线，用双引号包起来即可，例如 A["左|右"]', {
      line,
    })
  }
  const text = error instanceof Error ? error.message : String(error ?? '')
  // 剩下的情况里，mermaid 的第一行（`Lexical error on line 4:` 之类）比其余几行
  // 有用，后面的 Expecting/TAGEND 一行是给语法生成器看的。
  const first = text.split('\n').map((row) => row.trim()).find(Boolean) ?? ''
  return first || t('图表语法无法解析。')
}

/**
 * 尺寸变量：固有宽度写进 CSS 变量，宽高规则全交给样式表。
 *
 * 两个使用处要的东西相反——会话里「不超出栏宽」（min），整窗里「不因超宽而再缩
 * 一次」（max）——所以不能写死在 svg 上，只能把数字传出去。见 styles/03 的
 * `.diagram-svg svg` 与 `.diagram-zoom-panel svg`。
 */
function sizeVars(svg: string): Record<string, string> {
  const natural = svgNaturalWidth(svg)
  return natural ? { '--diagram-natural-width': `${natural}px` } : {}
}

/** 放大层里的那块画布：单独一层，便于在没有 DOM 的测试里比对结构。 */
export function DiagramZoomPanel({ svg }: { svg: string }) {
  return (
    <div
      className="diagram-zoom-panel"
      role="dialog"
      aria-modal="true"
      aria-label={t('图表预览')}
      style={sizeVars(svg) as CSSProperties}
      // 只有点空白处才关；点在图上也关会让人误以为没打开。
      onMouseDown={(event) => event.stopPropagation()}
      // 同一段 svg 再挂一次：矢量图放大不变形，也不需要重新渲染。
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  )
}

export function DiagramCanvas({ code, onFailed }: DiagramCanvasProps) {
  const [status, setStatus] = useState<Status>('loading')
  const [svg, setSvg] = useState('')
  // 末尾有几行因为画不出来被丢掉；`0` 表示整段都画上了。
  const [dropped, setDropped] = useState(0)
  const [zoomed, setZoomed] = useState(false)
  const theme = useInterfaceTheme()
  const failedRef = useRef(onFailed)
  failedRef.current = onFailed

  // 图换了或画失败时，整窗预览要跟着收起，否则里面留着上一张图。
  useEffect(() => {
    setZoomed(false)
  }, [svg, status])

  // Esc 关预览：与各处弹框一致，不让用户找关闭按钮。
  useEffect(() => {
    if (!zoomed) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setZoomed(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoomed])

  useEffect(() => {
    let cancelled = false
    setStatus('loading')
    setDropped(0)

    void (async () => {
      try {
        const mermaid = (await import('mermaid')).default
        if (cancelled) return
        if (initializedTheme !== theme) {
          mermaid.initialize({
            startOnLoad: false,
            // strict：转义标签、禁用点击跳转。图是渲染模型写的东西，不是网页。
            securityLevel: 'strict',
            theme: diagramThemeFor(theme),
            fontFamily: 'inherit',
            flowchart: { useMaxWidth: true },
            sequence: { useMaxWidth: true },
            gantt: { useMaxWidth: true },
          })
          initializedTheme = theme
        }
        // 先按原文画；文本末尾写出了语法错（引号没闭合之类）时，mermaid 会
        // 连整张图都拒绝，而前面几行其实合法，所以从末尾一行一行退着再试。
        const candidates = tailTrimCandidates(code)
        let drawn = ''
        let used = 0
        let lastError: unknown
        for (let index = 0; index < candidates.length; index += 1) {
          const id = nextDiagramId()
          try {
            const result = await mermaid.render(id, candidates[index] as string)
            drawn = result.svg
            used = index
            break
          } catch (error) {
            lastError = error
            // 失败的那次可能在 body 里留下临时容器，重试前清掉，否则会叠一层空 svg。
            document.getElementById(id)?.remove()
          }
          if (cancelled) return
        }
        if (cancelled) return
        if (!drawn) {
          setStatus('failed')
          failedRef.current?.(messageOf(lastError, code))
          return
        }
        setSvg(sanitizeSvg(drawn))
        setDropped(
          used === 0
            ? 0
            : code.replace(/\s+$/, '').split('\n').length -
                (candidates[used] as string).replace(/\s+$/, '').split('\n').length,
        )
        setStatus('ready')
      } catch (error) {
        if (cancelled) return
        setStatus('failed')
        failedRef.current?.(messageOf(error, code))
      }
    })()

    return () => {
      cancelled = true
    }
  }, [code, theme])

  if (status === 'failed') return null

  const openZoom = (): void => setZoomed(true)

  return (
    <div className="diagram-canvas" data-state={status}>
      {status === 'ready' ? (
        <>
          <div
            className="diagram-svg"
            role="button"
            tabIndex={0}
            aria-label={t('放大查看图表')}
            title={t('点击放大查看')}
            style={sizeVars(svg) as CSSProperties}
            onClick={openZoom}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                openZoom()
              }
            }}
            // mermaid.render 返回的就是一段完整 <svg>；sanitizeSvg 已去掉脚本、
            // 内联事件与 javascript: 链接。React 无法把字符串变成元素树，只能这里注入。
            dangerouslySetInnerHTML={{ __html: svg }}
          />
          {zoomed
            ? createPortal(
                <div
                  className="modal-backdrop diagram-zoom-backdrop"
                  data-export-skip
                  onMouseDown={() => setZoomed(false)}
                >
                  <DiagramZoomPanel svg={svg} />
                  <span className="diagram-zoom-hint">{t('点击空白处或按 Esc 关闭')}</span>
                </div>,
                document.body,
              )
            : null}
          {dropped > 0 ? (
            <p className="diagram-hint">
              {t('图已省略末尾 {n} 行：那几行不是有效的图语法', { n: dropped })}
            </p>
          ) : null}
        </>
      ) : (
        <span className="diagram-hint">{t('正在绘制图表…')}</span>
      )}
    </div>
  )
}

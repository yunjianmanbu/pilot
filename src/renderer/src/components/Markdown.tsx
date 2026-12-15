import {
  Fragment,
  isValidElement,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import ReactMarkdown, { defaultUrlTransform, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { resolveMediaRef } from '../../../shared/media'
import { copyText } from '../clipboard'
import { diagramSource, shouldRenderDiagram } from '../diagram'
import { highlightCode } from '../highlight'
import { looksLikeLocalPath, pathLabel, stripLineSuffix } from '../inline-path'
import { CheckIcon, CopyIcon } from '../icons'
import { t } from '../i18n'
import { repairUnclosedFence } from '../markdown-fence'
import { cachedFrame, frameBox, rememberFrame, type ImageFrame } from '../media-frame'
import { ImageLightbox } from './ImageLightbox'
import { DiagramCanvas } from './MermaidDiagram'

type AnchorProps = ComponentPropsWithoutRef<'a'> & ExtraProps

/** 取出 `<code>` 元素的纯文本；元素缺失时返回空串。 */
function textOf(node: ReactNode): string {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children)
  return ''
}

function CodeBlock({
  children,
  node,
  streaming,
}: { children?: ReactNode; streaming?: boolean } & ExtraProps) {
  const ref = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)

  // react-markdown 把围栏块渲染成 <pre><code class="language-xxx">，语言只写在
  // 内层元素的 class 上，所以这里把它读出来再自己着色。
  const element = Array.isArray(children) ? children[0] : children
  const className = isValidElement<{ className?: string }>(element)
    ? (element.props.className ?? '')
    : ''
  const lang = /language-([\w+#-]+)/.exec(className)?.[1]
  // 围栏信息行里语言标记之后的部分（```graph TD 的 TD）。mdast 的 meta 由
  // mdast-util-to-hast 挂在 hast 节点的 data 上；挂载点是内层 <code>，而这里
  // 拿到的是外层 <pre> 的 node，所以两处都看一遍。
  const fenceMeta =
    (node?.data as { meta?: unknown } | undefined)?.meta ??
    (node?.children?.[0] as { data?: { meta?: unknown } } | undefined)?.data?.meta
  const meta = typeof fenceMeta === 'string' ? fenceMeta : ''
  const code = useMemo(() => textOf(element), [element])
  const tokens = useMemo(() => highlightCode(code, lang), [code, lang])

  // 流程图、时序图这类语言标记（或裸围栏却以图种声明的块）画成图；
  // 其余一律保持原来的代码块，语法着色不受影响。
  const diagram = useMemo(() => shouldRenderDiagram(code, lang, meta), [code, lang, meta])
  // 人随时可以翻回源码看写法：图看的是结构，源码看的是语法。
  const [showSource, setShowSource] = useState(false)
  // 画不出来（语法错、图种不认识）时记下原因，并自动退到源码。
  const [diagramError, setDiagramError] = useState('')

  const copy = () => {
    // 直接复制源码而不是 `pre.innerText`：看图时页面上没有那个 <pre>。
    const text = code.replace(/\n+$/, '')
    if (!text) return
    void copyText(text).then((ok) => {
      if (!ok) return
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    })
  }

  // 认出语言才换成自己渲染的 <code>，否则保持默认输出，避免无谓的节点变化。
  const body = tokens ? (
    <code>
      {tokens.map((token, index) =>
        token.kind ? (
          <span className={`tok-${token.kind}`} key={index}>
            {token.text}
          </span>
        ) : (
          <Fragment key={index}>{token.text}</Fragment>
        ),
      )}
    </code>
  ) : (
    children
  )

  const drawing = diagram && !showSource

  return (
    <div className={diagram ? 'code-wrap code-wrap-diagram' : 'code-wrap'}>
      {diagram ? (
        <button
          className="code-toggle"
          type="button"
          // 导出 PDF / Word 时按钮不该跟着进文件（见 export-document 的 UI_ONLY）。
          data-export-skip
          onClick={() => {
            setShowSource((previous) => !previous)
            setDiagramError('')
          }}
        >
          {showSource ? t('显示图表') : t('显示源码')}
        </button>
      ) : null}
      <button className="code-copy" type="button" onClick={copy} title={t('复制代码')}>
        {copied ? <CheckIcon width={14} height={14} /> : <CopyIcon width={14} height={14} />}
      </button>
      {drawing ? (
        <DiagramCanvas
          code={diagramSource(code, lang, meta)}
          // 流式期间先不画：每个 chunk 都会重解析 markdown，重绘会让图反复闪。
          deferred={Boolean(streaming)}
          onFailed={(reason) => {
            setDiagramError(reason)
            setShowSource(true)
          }}
        />
      ) : (
        <>
          {diagramError ? (
            <p className="diagram-error">
              {t('图表未能渲染，已显示源码')}：{diagramError}
            </p>
          ) : null}
          <pre ref={ref}>{body}</pre>
        </>
      )}
    </div>
  )
}

/**
 * 从回复里抽出 `##` 级小节标题，用来在气泡顶部画一条可跳转的目录。
 *
 * 为什么需要它：四段报告（结果 / 验证 / 用法 / 风险）在屏幕上是一整块连续
 * 文字，读者要往下滚才知道这轮有几部分、自己关心的那部分在哪。目录条把「这
 * 条回复有哪些块」提到最前面，不依赖模型写得好看。
 *
 * 只取 `##`：`###` 是节内的细分，全列出来反而又变成一堆字；围栏代码块里的
 * `## ` 不是标题（那是 shell 注释或 diff），所以先按围栏状态跳过。
 */
export function sectionOutline(content: string): string[] {
  const titles: string[] = []
  /** 当前围栏的起始标记（``` 或 ~~~，可能出现四个以上）；null 表示不在围栏内。 */
  let fence: string | undefined
  for (const line of content.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (line.trim().startsWith(fence)) fence = undefined
      continue
    }
    if (fence) continue
    const title = /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/
      .exec(line)?.[1]
      ?.replace(/[*_`~]/g, '')
      .trim()
    if (title) titles.push(title)
  }
  return titles
}

/** 少于这个节数就不画目录：两三个标题的短回复，一行目录比正文还显眼。 */
const MIN_OUTLINE_SECTIONS = 3

/** 占位框进到视口多远才开始加载图片（px）。比一屏多一点点，滚动时图已经在。 */
const IMAGE_PRELOAD_MARGIN = 320

/**
 * 正文里的一张图。
 *
 * 「有图就抖」的四个成因都在这一个组件里掐掉：
 *
 * 1. **流式期间不画 `<img>`**（`deferred`）。流式回答的每一帧都会重新解析整段
 *    markdown，此时若挂着 `<img>`，图片字节随流量陆续到齐、`src` 还在被截断，
 *    高度就在 0 与实际高度之间来回；下面的正文每帧被顶动，读者看到的就是抖。
 *    读者已经明确允许图片晚一点出现，所以流式期间只留一块固定比例的占位。
 * 2. **占位和真图用同一份几何**（`frameBox`）。宽度、宽高比都相同，占位换成图
 *    时高度早在占位那一帧就是最终值，不会再顶一次正文。
 * 3. **流式期间就把尺寸量好**。`deferred` 只挡住 `<img>` 进 DOM，不挡预取：
 *    等本轮结束、`streaming` 落回 false 时，尺寸已在缓存里，图在第一帧就直接
 *    带着最终宽高出现，不再经过「未知占位 → 长高」那一下。
 * 4. **量过的尺寸跨挂载保留**（`media-frame.ts` 的缓存）。结束后正式消息会带
 *    同一张图重新挂载，命中缓存时第一帧就是最终几何。
 *
 * 历史消息里成批的图仍不让它们同时开跑：占位进到视口附近才预取（原来的
 * `loading="lazy"` 语义）。`data-md-src` / `data-md-alt` 是给导出用的——导出
 * 取的是 DOM，此时可能还停在占位上，`export-document.ts` 靠它还原 `<img>`。
 */
function MediaImage({
  src,
  alt,
  title,
  deferred,
  zoomable,
  onZoom,
}: {
  src: string
  alt: string
  title?: string
  deferred: boolean
  zoomable: boolean
  onZoom: () => void
}) {
  const hostRef = useRef<HTMLSpanElement>(null)
  // 首帧就用缓存里的尺寸：重挂载的图因此一次位移都没有。
  const [frame, setFrame] = useState<ImageFrame | null>(() => cachedFrame(src))
  const [failed, setFailed] = useState(false)
  /** 占位已经进到视口附近：可以开始预取了。 */
  const [near, setNear] = useState(false)

  useEffect(() => {
    if (near) return
    const host = hostRef.current
    if (!host) return
    // 占位本来就在视口里就别等一次异步回调：图片该立刻开始加载。
    const rect = host.getBoundingClientRect()
    const visible =
      rect.bottom > -IMAGE_PRELOAD_MARGIN &&
      rect.top < window.innerHeight + IMAGE_PRELOAD_MARGIN &&
      rect.right > -IMAGE_PRELOAD_MARGIN &&
      rect.left < window.innerWidth + IMAGE_PRELOAD_MARGIN
    if (visible || typeof IntersectionObserver === 'undefined') {
      setNear(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        setNear(true)
        observer.disconnect()
      },
      { rootMargin: `${IMAGE_PRELOAD_MARGIN}px 0px` },
    )
    observer.observe(host)
    return () => observer.disconnect()
  }, [near])

  useEffect(() => {
    if (src === '') return
    // 换了一张图（流式里同一个位置被改写）：先看缓存，没有才退回占位。
    const hit = cachedFrame(src)
    setFrame(hit)
    setFailed(false)
    // 尺寸已经在缓存里就不必再探一次；流式期间同样预取，好让本轮结束时
    // 直接出图（见上面第 3 条）。
    if (hit || !near) return
    let cancelled = false
    const probe = new Image()
    probe.decoding = 'async'
    probe.onload = () => {
      if (cancelled) return
      const next = rememberFrame(src, probe.naturalWidth, probe.naturalHeight)
      if (next) setFrame(next)
      else setFailed(true)
    }
    probe.onerror = () => {
      if (!cancelled) setFailed(true)
    }
    probe.src = src
    return () => {
      cancelled = true
      probe.onload = null
      probe.onerror = null
    }
  }, [near, src])

  // 图片字节坏了：退回占位并清掉缓存里的尺寸，下次别拿它去撑高度。
  const dropFrame = () => {
    rememberFrame(src, 0, 0)
    setFrame(null)
    setFailed(true)
  }

  if (frame && !deferred) {
    return (
      <img
        src={src}
        alt={alt}
        title={title}
        width={frame.width}
        height={frame.height}
        decoding="async"
        // 高度由比例算出来：插入时就是最终高度，图片编码完成不会再推一次正文。
        style={{ aspectRatio: frameBox(frame).aspectRatio }}
        className={`md-image${zoomable ? ' zoomable' : ''}`}
        onClick={zoomable ? onZoom : undefined}
        onError={dropFrame}
      />
    )
  }

  // 占位：几何与真图完全一致（见第 2 条），所以换成图时不推正文。
  return (
    <span
      ref={hostRef}
      className={`md-image-frame${zoomable ? ' zoomable' : ''}`}
      style={frame ? frameBox(frame) : undefined}
      data-state={deferred ? 'deferred' : failed ? 'failed' : 'loading'}
      data-md-src={src}
      data-md-alt={alt}
      title={title ?? alt}
    >
      <span className="md-image-frame-label">{failed ? t('图片未能显示') : alt || t('图片')}</span>
    </span>
  )
}

const Link = ({ node, href, children, ...props }: AnchorProps) => {
  void node
  const open = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (!href || !/^(https?|mailto|pilot-media):/i.test(href)) return
    event.preventDefault()
    // Modifier-click keeps the old "open in the system browser" escape hatch.
    const external = event.altKey || event.metaKey || event.ctrlKey || event.shiftKey
    void window.pilot.openLink(href, external)
  }
  return (
    <a {...props} href={href} title={href} rel="noreferrer" onClick={open}>
      {children}
    </a>
  )
}

export const Markdown = memo(function Markdown({
  content,
  baseDir,
  workspace,
  sections,
  streaming,
  onOpenPath,
}: {
  content: string
  /**
   * Folder of the markdown file. A relative `![](img/a.png)` is rewritten to a
   * `pilot-media:` URL inside that folder, so a previewed README shows its own
   * screenshots instead of a broken image. Chat answers pass nothing.
   *
   * `''` is meaningful: it means the folder is the workspace root.
   */
  baseDir?: string
  /**
   * 这份 markdown 所属工作区的绝对根。收藏的文件可能在别的工作区里，图片 URL
   * 必须带上自己的根，否则 `pilot-media` 会按当前工作区去找而 404。
   */
  workspace?: string
  /**
   * 在顶部画一条小节目录（仅会话里的成品回复）。流式回答不传：内容还在增
   * 长，目录会一跳一跳地长出来，每次都把正文推下去。
   */
  sections?: boolean
  /**
   * 这段 markdown 还在流式生成中。
   *
   * 流式区里的图只画占位、不加载字节：每帧重解析时图片高度在 0 与实际之间反复
   * 变化，正文和跟随滚动就会一直抖。本轮结束后正式消息会带着同一张图重新渲染，
   * 那时再一次性、带着已知尺寸出现。
   */
  streaming?: boolean
  /**
   * 正文里的本机路径被点中时回调，参数是正文里的原文（含行号）。
   *
   * 只有聊天回复传：预览文档里的路径属于那份文档的语境，点开跳到文件面板
   * 反而离开了读者正在看的东西，所以在别处不传就不渲染可点样式。
   */
  onOpenPath?: (raw: string) => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  /** 正文里被点开的图。与聊天记录里的灯箱是同一个组件，只是单张、不能翻页。 */
  const [zoom, setZoom] = useState<{ src: string; alt: string } | null>(null)
  // 漏写了闭合 ``` 时，markdown 解析器会把围栏之后的整段正文都算进代码块：
  // 图源码里混进中文段落，mermaid 必然失败，正文也跟着消失。在交给解析器之前
  // 先补上闭合标记，并把明显不再属于图的那段挪回正文（内容一个字不改）。
  const repaired = useMemo(() => repairUnclosedFence(content), [content])
  // 按标题文本定位而不是按序号：`> ## x` 这类嵌套写法能渲染出 <h2>，却不在
  // 行首，目录里没有它，用序号就会整体错一位。
  const outline = useMemo(
    () => (sections ? sectionOutline(repaired.content) : []),
    [repaired.content, sections],
  )
  const showOutline = outline.length >= MIN_OUTLINE_SECTIONS

  const jumpTo = (title: string) => {
    const headings = rootRef.current?.querySelectorAll('h2')
    if (!headings?.length) return
    const exact = [...headings].find((heading) => heading.textContent?.trim() === title)
    const target = exact ?? headings[0]
    target?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }

  return (
    <div
      className={`markdown${baseDir === undefined ? '' : ' markdown-doc'}`}
      ref={rootRef}
    >
      {showOutline ? (
        <nav className="answer-sections" aria-label={t('回复目录')}>
          {outline.map((title, index) => (
            <Fragment key={`${index}-${title}`}>
              {index ? <span className="answer-sections-sep">·</span> : null}
              <button type="button" data-export-skip onClick={() => jumpTo(title)}>
                {title}
              </button>
            </Fragment>
          ))}
        </nav>
      ) : null}
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        /*
         * react-markdown 只放行 http(s)、mailto、tel 这类已知协议，其余一律
         * 清成空串。助手在回复里贴一张工作区里的图时，引用会被解析成
         * `pilot-media://…`，默认规则会把 src 抹掉：图既不显示，也点不开。
         * 这里只给这一个自家协议开口，其余仍交给默认变换，`javascript:` 这类
         * 依旧被清掉。
         */
        urlTransform={(url) =>
          url.toLowerCase().startsWith('pilot-media:') ? url : defaultUrlTransform(url)
        }
        components={{
          pre: ({ children, node }) => (
            <CodeBlock node={node} streaming={Boolean(streaming)}>
              {children}
            </CodeBlock>
          ),
          /*
           * 回复里常直接写 `src/main/store.ts:2668` 这种位置。行内代码过去只能
           * 选中复制，读者要知道它在哪个目录，得自己把路径拼到任务资源里翻。
           * 命中本机路径时换成按钮：点一下打开任务资源的文件分类并落到那个目录。
           *
           * 围栏块里的 `<code>` 也会走到这里，所以先排除多行与带语言名的节点——
           * 代码块里的一行路径仍然是代码，不是导航入口。
           */
          code: ({ node, className, children, ...props }) => {
            const text = textOf(children)
            const multiLine =
              node?.position?.start.line !== undefined &&
              node.position?.end.line !== undefined &&
              node.position.start.line !== node.position.end.line
            if (onOpenPath && !className && !multiLine && looksLikeLocalPath(text)) {
              return (
                <button
                  type="button"
                  className="inline-path"
                  data-export-skip
                  title={t('在任务资源里打开 {path}', { path: stripLineSuffix(text) })}
                  onClick={() => onOpenPath(text)}
                >
                  {pathLabel(text)}
                </button>
              )
            }
            void node
            return (
              <code className={className} {...props}>
                {children}
              </code>
            )
          },
          a: Link,
          table: ({ node, ...props }) => {
            void node
            return (
              <div className="table-wrap">
                <table {...props} />
              </div>
            )
          },
          img: ({ node, src, alt, title }) => {
            void node
            // Only relative references are rewritten; an http(s) image keeps
            // its own URL and is blocked by the page CSP, as before.
            const resolved =
              baseDir === undefined ? src : (resolveMediaRef(baseDir, src, workspace) ?? src)
            // urlTransform 把 `javascript:` 这类协议清成了空串。渲染一个没有 src
            // 的 <img> 会让浏览器重新请求一次当前页面，控制台还会报警告，所以
            // 干脆不画：反正这样的引用也从来没有显示成功过。
            if (!resolved) return null
            return (
              <MediaImage
                src={resolved}
                alt={alt ?? ''}
                {...(title ? { title } : {})}
                deferred={Boolean(streaming)}
                zoomable={baseDir === undefined}
                onZoom={() => setZoom({ src: resolved, alt: alt ?? '' })}
              />
            )
          },
        }}
      >
        {repaired.content}
      </ReactMarkdown>
      {zoom ? (
        <ImageLightbox images={[zoom.src]} alt={zoom.alt} onClose={() => setZoom(null)} />
      ) : null}
    </div>
  )
})

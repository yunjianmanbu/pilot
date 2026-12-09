/**
 * 代码块 → 图表：判断哪块该交给 mermaid 画。
 *
 * 为什么是 mermaid 而不是 PlantUML / Graphviz：这一层只做「屏幕上立刻出图」，
 * 不能要求用户装 Java 或 dot，也不能让内容发到外部服务去渲染。mermaid 是纯
 * 前端库，flowchart、时序图、类图、状态图、ER 图、甘特图、思维导图、pie、
 * gitGraph、时间线、C4 都在同一个包里，所以这里认的就是它这一族语法。
 *
 * 识别分两条路：
 * 1. 语言标记写了 mermaid（或 `mmd`、图种名）——明确要求画图；
 * 2. 裸围栏（没有语言标记）但首行就是图种声明，例如 `graph TD`、
 *    `sequenceDiagram`。模型经常不加标记就吐图，这一条让它们也能出图。
 *    没有标记且首行不像图时一律当普通代码块，否则一段以 `graph` 开头的文本
 *    会被误画成图。
 */

/**
 * 语言标记归一化。模型写 `stateDiagram-v2`、`StateDiagram`、`xychart-beta`
 * 都是同一族语法，识别不能因为大小写或连字符漏掉，所以先压成小写无分隔符。
 */
function normalizeTag(language: string | undefined): string {
  return (language ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '')
}

/** 写了这个标记就是要求画图：只收 mermaid 自己的图种名与别名。 */
const MERMAID_TAGS = new Set([
  'mermaid',
  'mermaidjs',
  'mmd',
  'flowchart',
  'graph',
  'sequencediagram',
  'classdiagram',
  'classdiagramv2',
  'statediagram',
  'statediagramv2',
  'erdiagram',
  'gantt',
  'mindmap',
  'timeline',
  'gitgraph',
  'journey',
  'quadrantchart',
  'requirementdiagram',
  'pie',
  'sankey',
  'sankeybeta',
  'xychart',
  'xychartbeta',
  'blockbeta',
  'packetbeta',
  'kanban',
  'zenuml',
  'c4context',
  'c4container',
  'c4component',
  'c4dynamic',
  'c4deployment',
  'architecturebeta',
  'radarbeta',
  'treemapbeta',
])

/**
 * 既是图种又是普通英文词的标记（`graph` 可以是一段讲图的笔记）。
 * 这些只认真正的图种声明行，不按标记直接画。
 */
const GENERIC_TAGS = new Set(['graph'])

/** 首行图种声明。顺序无关，正则一次性匹配。 */
const DIAGRAM_HEADER =
  /^(flowchart|graph|sequenceDiagram|classDiagram(-v2)?|stateDiagram(-v2)?|erDiagram|journey|gantt|pie|quadrantChart|requirementDiagram|gitGraph|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|mindmap|timeline|zenuml|sankey-beta|xychart-beta|block-beta|packet-beta|kanban|architecture-beta|radar-beta|treemap-beta)(\s|$)/

/** ```` ```graph ```` 后面必须跟方向，`graph theory …` 不是图。 */
const GRAPH_HEADER = /^(flowchart|graph)\s+(TD|TB|BT|RL|LR)\b/

/** 没有语言标记时，只有这些标记算「没写语言」，才允许按首行猜。 */
const BLANK_TAGS = new Set(['', 'text', 'txt', 'plain', 'plaintext', '纯文本'])

export function isMermaidTag(language: string | undefined): boolean {
  return MERMAID_TAGS.has(normalizeTag(language))
}

/**
 * 首行（跳过空行、`%%` 注释与 front matter）是否是 mermaid 的图种声明。
 *
 * front matter 是 mermaid 自己的语法（`---` 里写 title/config），裸围栏图块
 * 常带它；不跳过这一段，首行永远是 `---`，整块就认不出来。
 */
export function looksLikeMermaid(source: string): boolean {
  const lines = source.split('\n').map((line) => line.trim())
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1)
    if (end > 0) lines.splice(0, end + 1)
  }
  for (const line of lines) {
    if (!line) continue
    if (line.startsWith('%%')) continue
    return DIAGRAM_HEADER.test(line)
  }
  return false
}

/** 取第一行真正的内容：跳过空行与 `%%` 注释行。 */
function firstContentLine(source: string): string | undefined {
  return source
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('%%'))
}

/** 围栏 info string 里的方向词：```` ```graph TD ```` 的 `TD` 就是这个位置。 */
const META_DIRECTION = /^(TD|TB|BT|RL|LR)\b/i

/**
 * 这块内容是否该画成图。
 *
 * 写了别的语言（js、python、diff……）就绝不猜：那是代码，画不出来还会盖掉高亮。
 *
 * `meta` 是围栏信息行里语言标记之后的部分（```` ```graph TD ```` 的 `TD`），
 * 由 react-markdown 的 hast 节点带下来。
 */
export function shouldRenderDiagram(
  source: string,
  language: string | undefined,
  meta?: string,
): boolean {
  if (!source.trim()) return false
  const tag = normalizeTag(language)
  if (MERMAID_TAGS.has(tag)) {
    // 裸 `graph` 也可能是讲图的一段文字，只认带方向的写法：正文首行写
    // `graph LR`，或者信息行直接写 `graph TD`。
    if (!GENERIC_TAGS.has(tag)) return true
    const first = firstContentLine(source)
    if (first !== undefined && GRAPH_HEADER.test(first)) return true
    return META_DIRECTION.test((meta ?? '').trim())
  }
  if (!BLANK_TAGS.has(tag)) return false
  return looksLikeMermaid(source)
}

/** 通用标记：它们只说「这是 mermaid」，本身不是图种名。 */
const ALIAS_TAGS = new Set(['mermaid', 'mermaidjs', 'mmd'])

/**
 * 交给 mermaid 的源码。
 *
 * mermaid 只看正文首行有没有图种声明，而三种常见围栏写法都把声明写在了围栏
 * 信息行里，正文里根本没有：
 *
 * - ```` ```stateDiagram-v2 ````：图种名当语言标记；
 * - ```` ```graph TD ````：图种名加方向；
 * - ```` ```mermaid graph LR ````：别名加声明。
 *
 * 这里把信息行里的那部分补回第一行，正文本身一个字符不改，于是 `显示源码`
 * 看到的仍是模型原来写的内容。
 */
export function diagramSource(
  source: string,
  language: string | undefined,
  meta?: string,
): string {
  const tag = (language ?? '').trim()
  const normalized = normalizeTag(tag)
  const extra = (meta ?? '').trim()
  if (!normalized) return source
  if (!MERMAID_TAGS.has(normalized)) return source
  const alias = ALIAS_TAGS.has(normalized)
  // 信息行里可能已经带了完整声明（```mermaid graph LR）。
  const declared = alias ? extra : `${tag}${extra ? ` ${extra}` : ''}`
  if (looksLikeMermaid(source)) return source
  if (declared && looksLikeMermaid(declared)) return `${declared}\n${source}`
  // 别名加一个不像声明的尾巴（```mermaid TD）时不做猜测，让 mermaid 自己报错。
  return alias ? source : `${declared}\n${source}`
}

/**
 * 画不出来时的退让候选：先试原文，再从末尾一行一行去掉重试。
 *
 * 为什么需要它：模型写图时偶尔把最后一条语句写残（引号没闭合、`]` 漏掉），
 * 这种错会让整张图一个字都出不来，而前 9 行其实完全合法。mermaid 的报错在
 * 这类「到文件末尾才发现」的情况下只报行数等于总行数加一，指不到具体哪一行
 * （实测：39 行的图报 `Parse error on line 40`），所以不能靠报错定位，只能从
 * 末尾逐行退。
 *
 * 保留首行不动：那是图种声明，去掉它连图都认不出来。
 */
export const DIAGRAM_TAIL_RETRIES = 5

export function tailTrimCandidates(source: string, attempts = DIAGRAM_TAIL_RETRIES): string[] {
  const candidates = [source]
  const lines = source.replace(/\s+$/, '').split('\n')
  let end = lines.length
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let next = end - 1
    while (next > 1 && !(lines[next - 1] as string).trim()) next -= 1
    if (next < 2) break
    end = next
    candidates.push(lines.slice(0, end).join('\n'))
  }
  return candidates
}

/**
 * 界面主题 → mermaid 主题。
 *
 * 应用只有 dark / light 两套；`default` 是 mermaid 的浅色内置主题，`dark` 是它
 * 的深色主题。认不出的值给深色，与界面默认值一致。
 */
export function diagramThemeFor(theme: string | undefined): 'dark' | 'default' {
  return theme === 'light' ? 'default' : 'dark'
}

let diagramSeq = 0

/**
 * mermaid.render 要一个页面内唯一的 id：同一个 id 渲染两次会把节点写进上一次
 * 留下的 div 里，图就会叠在一起。React 严格模式下 effect 会跑两遍，所以不能
 * 用固定 id，也不能用 useId（两次调用拿到的是同一个值）。
 */
export function nextDiagramId(): string {
  diagramSeq += 1
  return `pilot-diagram-${diagramSeq}`
}

/**
 * 注入前把 SVG 里能执行或能连外网的东西去掉。
 *
 * mermaid 的 `securityLevel: 'strict'` 已经会转义标签，但图表源码来自模型输出，
 * 属于不可信输入；这里再拦一层 `<script>`、内联事件和 `javascript:` 链接，
 * 代价是几次正则，收益是即使 mermaid 哪天放宽了清理也不会在本应用里执行脚本。
 */
export function sanitizeSvg(svg: string): string {
  return svg
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<script[^>]*\/>/gi, '')
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '')
    .replace(/(href|xlink:href)\s*=\s*"(?:javascript|data:text\/html)[^"]*"/gi, '')
    .replace(/(href|xlink:href)\s*=\s*'(?:javascript|data:text\/html)[^']*'/gi, '')
}

/**
 * 画不出来时该怎么向用户交代。
 *
 * 只产出「第几行 + 属于哪类错」，不碰源码：mermaid 的报错原文是给语法生成器
 * 看的（`Expecting 'SQE', 'DOUBLECIRCLEEND', … got 'PS'`），照搬给用户等于没
 * 有提示；而自动补引号又会把本来就对的图改坏，所以这一层只负责把话说明白。
 */
export type DiagramFailure = {
  /** mermaid 报出的行号（1 起，相对传进去的源码）；读不出来为 null。 */
  line: number | null
  /**
   * 该行节点文字里没加引号、被 mermaid 当成结构符的两个字符：
   * `unquoted-paren` 是圆括号，`unquoted-pipe` 是竖线。
   */
  cause: 'unquoted-paren' | 'unquoted-pipe' | 'unknown'
}

/** 双引号里是字面文字，里面的括号与竖线不参与语法。 */
function stripQuotedText(line: string): string {
  return line.replace(/"[^"]*"/g, '""')
}

/**
 * 节点文字里有没有未加引号的结构符。
 *
 * 竖线只在方括号/花括号包着的节点文字里才是错：`A -->|是| B` 的竖线是边标签
 * 分隔符，本来就合法，不能一并报。
 */
function failureCauseOf(line: string): DiagramFailure['cause'] {
  const text = stripQuotedText(line)
  if (text.includes('(')) return 'unquoted-paren'
  if (/\[[^\]]*\|[^\]]*\]|\{[^}]*\|[^}]*\}/.test(text)) return 'unquoted-pipe'
  return 'unknown'
}

/**
 * 从 mermaid 的报错里读出「哪一行、为什么」。
 *
 * `on line N` 是 mermaid 解析器唯一稳定的锚点；把它对回源码那行，再去掉双引号
 * 里的字面文字，剩下的 `(` 就是「圆角节点起始符被误当成结构符」的那一类，也正是
 * `A[PilotLogo(dev)]` 这种写法失败的原因。
 */
export function describeDiagramFailure(error: unknown, source: string): DiagramFailure {
  const text = error instanceof Error ? error.message : String(error ?? '')
  const match = /on line (\d+)/i.exec(text)
  const line = match ? Number(match[1]) : null
  if (line === null) return { line: null, cause: 'unknown' }
  const target = source.split('\n')[line - 1] ?? ''
  return { line, cause: failureCauseOf(target) }
}

/**
 * 从一段 mermaid SVG 里读出它画出来到底有多宽（CSS 像素）。
 *
 * 为什么要专门算：mermaid 给 svg 写的是 `width="100%"` 加一条内联
 * `max-width: <固有宽度>px`，浏览器据此只知道「最大多少」，不知道「本来多大」。
 * 宽度全交给外部容器时只有两个结果——要么被 flex 收缩压成巴掌大，要么被拉满
 * 整栏把小图放到两三倍。真正想要的显示宽度是「固有宽度，但不超出可用宽度」，
 * 而固有宽度只能从 `viewBox` 的第三个数字里拿。
 *
 * 拿不到（没有 viewBox、数字非法、零宽）时返回 null，由调用方回退到纯 CSS。
 */
export function svgNaturalWidth(svg: string): number | null {
  const match = /viewBox\s*=\s*["']([^"']+)["']/i.exec(svg)
  if (!match) return null
  const parts = (match[1] as string).trim().split(/[\s,]+/)
  if (parts.length !== 4) return null
  const width = Number(parts[2])
  if (!Number.isFinite(width) || width <= 0) return null
  return Math.round(width)
}

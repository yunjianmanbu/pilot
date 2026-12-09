/**
 * 未闭合围栏的修复。
 *
 * 模型偶尔会漏写 `mermaid` 围栏的闭合 ```，后果比「图没画出来」严重得多：
 * markdown 解析器会把围栏之后**整条回复的正文**都算进这个代码块。图源码里混进
 * 中文段落与表格，mermaid 必然解析失败，用户看到的是一块「图表未能渲染」加一
 * 大段源码，真正的答案反而不见了。
 *
 * 这里只做一件事：发现最后一个围栏没有闭合时，把「明显不再是图语法」的那段
 * 挪出围栏，并在交界处补上闭合标记。挪出去的内容一个字不改，仍然是原来的
 * markdown，标题、表格、列表都能正常渲染。
 *
 * 三条边界：
 * 1. 只在**确实未闭合**时动手。闭合正常的围栏一律原样返回。
 * 2. 只有图族围栏才找正文边界；别的语言（js、diff……）只补末尾标记，绝不从
 *    中间截断——截断一段代码比补一个标记危险得多。
 * 3. 边界必须紧跟空行，且连续多行都像正文。一行误判就退化成「只补标记」，
 *    与修复前的行为相同。
 */
import { isMermaidTag, looksLikeMermaid } from './diagram'

export interface FenceRepair {
  content: string
  /** 内容是否被改动过。 */
  repaired: boolean
  /** 被从句内挪到围栏外的正文行数；`0` 表示只补了闭合标记、没有挪动内容。 */
  movedLines: number
}

/** 围栏标记行：三个以上的反引号或波浪号，前面最多三个空格。 */
const FENCE = /^\s{0,3}(`{3,}|~{3,})(.*)$/

/** 以图关键字开头的行：这些无论形状如何都属于图。 */
const DIAGRAM_KEYWORD =
  /^\s*(%%|end\s*$|subgraph\b|direction\b|classDef\b|class\s|style\s|click\s|linkStyle\b|accTitle\b|accDescr\b|title\b|section\b|participant\b|actor\b|note\b|loop\b|alt\b|else\b|opt\b|par\b|critical\b|break\b|rect\b|activate\b|deactivate\b|state\s|dateFormat\b|axisFormat\b|excludes\b|gantt\b|journey\b|mindmap\b|timeline\b|pie\b|requirement\b|gitGraph\b)/

/**
 * 连线记号。图里的节点关系必须靠它们表达，所以「含箭头的行」一定是图语句。
 * 刻意不收单个连字符：`401-424`、`v1.0-rc` 这类正文里的连字符会造成误判。
 */
const DIAGRAM_LINK = /(-->|---|==>|-\.->|--x|--o|->>|-->>|:::|\.\.>|\[\*\])/

/** 一行是否还属于图。 */
function looksLikeDiagramLine(line: string): boolean {
  return DIAGRAM_KEYWORD.test(line) || DIAGRAM_LINK.test(line)
}

/**
 * 图块里第一处「正文」的位置，找不到返回 -1。
 *
 * 判据要同时满足三条，缺一不可：
 * - 该行不是空行；
 * - 上一行是空行（图里连着写的语句不会被当成正文）；
 * - 该行没有任何图语法特征。
 */
function firstProseIndex(body: string[]): number {
  for (let index = 1; index < body.length; index += 1) {
    const line = body[index] as string
    if (!line.trim()) continue
    if ((body[index - 1] as string).trim() !== '') continue
    if (looksLikeDiagramLine(line)) continue
    return index
  }
  return -1
}

/** 围栏信息行里的语言标记，`''` 表示没写语言。 */
function fenceLanguage(info: string): string {
  return (info.trim().split(/\s+/)[0] ?? '').trim()
}

export function repairUnclosedFence(content: string): FenceRepair {
  const lines = content.split('\n')
  let open = -1
  let mark = ''
  let lang = ''

  for (let index = 0; index < lines.length; index += 1) {
    const match = FENCE.exec(lines[index] as string)
    if (!match) continue
    const marker = match[1] as string
    if (open < 0) {
      open = index
      mark = marker
      lang = fenceLanguage(match[2] ?? '')
      continue
    }
    // 闭合要求：同一种字符、长度不短于开启、标记之后没有内容。
    if (marker[0] === mark[0] && marker.length >= mark.length && !(match[2] ?? '').trim()) {
      open = -1
      mark = ''
      lang = ''
    }
  }

  if (open < 0) return { content, repaired: false, movedLines: 0 }

  const body = lines.slice(open + 1)
  const isDiagram = isMermaidTag(lang) || (!lang && looksLikeMermaid(body.join('\n')))
  const cut = isDiagram ? firstProseIndex(body) : -1

  if (cut > 0) {
    const head = lines.slice(0, open + 1 + cut)
    while (head.length > open + 1 && !(head[head.length - 1] as string).trim()) head.pop()
    const tail = lines.slice(open + 1 + cut)
    while (tail.length && !(tail[0] as string).trim()) tail.shift()
    // 只有一段像样的正文才值得截断；只剩一两行时宁可只补标记。
    if (tail.filter((line) => line.trim()).length >= 2) {
      return {
        content: [...head, mark, '', ...tail].join('\n'),
        repaired: true,
        movedLines: body.length - cut,
      }
    }
  }

  const head = [...lines]
  while (head.length && !(head[head.length - 1] as string).trim()) head.pop()
  return { content: [...head, mark].join('\n'), repaired: true, movedLines: 0 }
}

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  describeDiagramFailure,
  diagramSource,
  diagramThemeFor,
  isMermaidTag,
  looksLikeMermaid,
  nextDiagramId,
  sanitizeSvg,
  shouldRenderDiagram,
  tailTrimCandidates,
} from '../src/renderer/src/diagram'

/**
 * 代码块里的流程图族渲染。
 *
 * 这里盯两件事：
 * 1. 该画的画（mermaid 标记、图种名标记、裸围栏但首行是图种声明）；
 * 2. 不该画的绝不画——别的语言、看起来像图但其实是一段文字的块必须留着代码。
 *
 * 真正的绘制要 DOM 与 mermaid 本体，在实机里验证；这里守的是判据和链路。
 */
const root = path.join(__dirname, '..')
const read = (...parts: string[]): string =>
  readFileSync(path.join(root, ...parts), 'utf8')

const flowchart = 'flowchart TD\n  A[开始] --> B{判断}\n  B -->|是| C[结束]'

describe('判断哪块该画成图', () => {
  it('明确标了 mermaid 或 mmd 就画', () => {
    expect(isMermaidTag('mermaid')).toBe(true)
    expect(isMermaidTag('MMD')).toBe(true)
    expect(shouldRenderDiagram(flowchart, 'mermaid')).toBe(true)
    expect(shouldRenderDiagram('any text at all', 'mmd')).toBe(true)
  })

  it('语言标记写了图种名也画', () => {
    for (const tag of ['flowchart', 'sequenceDiagram', 'classDiagram', 'erDiagram', 'mindmap']) {
      expect(isMermaidTag(tag)).toBe(true)
    }
  })

  it('图种名带版本后缀或连字符时照样认（常见写法）', () => {
    for (const tag of [
      'graph',
      'stateDiagram-v2',
      'classDiagram-v2',
      'xychart-beta',
      'sankey-beta',
      'block-beta',
      'pie',
      'C4Context',
      'architecture-beta',
    ]) {
      expect(isMermaidTag(tag)).toBe(true)
    }
    // ```graph TD``` 是最常见的流程图写法之一，必须直接画。
    expect(shouldRenderDiagram(flowchart, 'graph')).toBe(true)
    expect(shouldRenderDiagram('graph LR\n A-->B', 'graph')).toBe(true)
    // 方向写在围栏信息行里（```graph TD）也算。
    expect(shouldRenderDiagram('A-->B', 'graph', 'TD')).toBe(true)
    expect(shouldRenderDiagram('A-->B', 'graph', 'LR')).toBe(true)
  })

  it('`graph` 也可能是一段讲图的文字，不带方向就保持代码块', () => {
    expect(shouldRenderDiagram('graph theory is a branch of math', 'graph')).toBe(false)
    expect(shouldRenderDiagram('graph', 'graph')).toBe(false)
    expect(shouldRenderDiagram('graph theory', 'graph', 'and more')).toBe(false)
  })

  it('裸围栏靠首行图种声明认出来', () => {
    expect(looksLikeMermaid(flowchart)).toBe(true)
    expect(looksLikeMermaid('sequenceDiagram\n A->>B: hi')).toBe(true)
    expect(looksLikeMermaid('%% 注释\ngraph LR\n A-->B')).toBe(true)
    expect(shouldRenderDiagram(flowchart, undefined)).toBe(true)
    expect(shouldRenderDiagram(flowchart, 'text')).toBe(true)
  })

  it('带 front matter 的图块也能靠首行认出来', () => {
    const withMatter = '---\ntitle: 登录流程\n---\nflowchart TD\n A-->B'
    expect(looksLikeMermaid(withMatter)).toBe(true)
    expect(shouldRenderDiagram(withMatter, undefined)).toBe(true)
    // front matter 后面不是图种时仍然是普通文本。
    expect(looksLikeMermaid('---\ntitle: 笔记\n---\n今天做了三件事')).toBe(false)
  })

  it('别的语言绝不猜：那是代码，不是图', () => {
    expect(shouldRenderDiagram(flowchart, 'ts')).toBe(false)
    expect(shouldRenderDiagram(flowchart, 'python')).toBe(false)
    expect(shouldRenderDiagram('const x = 1', 'js')).toBe(false)
  })

  it('没有标记、首行也不是图种时保持代码块', () => {
    expect(shouldRenderDiagram('一段普通文字，说明图怎么画', '')).toBe(false)
    // `graph` 只有在行首作为图种声明时才成立，句中出现不算。
    expect(shouldRenderDiagram('下图 graph 展示了流程', '')).toBe(false)
    expect(shouldRenderDiagram('   ', 'mermaid')).toBe(false)
  })
})

describe('用图种名当语言标记时补声明行', () => {
  it('```stateDiagram-v2``` 的正文没有声明行，渲染前补上', () => {
    expect(diagramSource('[*] --> 空闲\n空闲 --> 运行: 发送', 'stateDiagram-v2')).toBe(
      'stateDiagram-v2\n[*] --> 空闲\n空闲 --> 运行: 发送',
    )
    expect(diagramSource('A->>B: hi', 'sequenceDiagram')).toBe('sequenceDiagram\nA->>B: hi')
  })

  it('方向写在围栏信息行里时，把整条声明补回去', () => {
    expect(diagramSource('A-->B', 'graph', 'TD')).toBe('graph TD\nA-->B')
    expect(diagramSource('A-->B', 'flowchart', 'LR')).toBe('flowchart LR\nA-->B')
    expect(diagramSource('A-->B', 'mermaid', 'graph LR')).toBe('graph LR\nA-->B')
  })

  it('正文已有声明、或标记是 mermaid/mmd 时原样交给 mermaid', () => {
    expect(diagramSource(flowchart, 'mermaid')).toBe(flowchart)
    expect(diagramSource(flowchart, 'mmd')).toBe(flowchart)
    expect(diagramSource(flowchart, 'flowchart')).toBe(flowchart)
    expect(diagramSource('随便一段话', 'mermaid')).toBe('随便一段话')
    expect(diagramSource('随便一段话', 'ts')).toBe('随便一段话')
    // 别名 + 不像声明的尾巴：不猜，让 mermaid 自己报错。
    expect(diagramSource('A-->B', 'mermaid', 'TD')).toBe('A-->B')
  })
})

describe('注入前的清洗', () => {
  it('去掉 script、内联事件与 javascript: 链接', () => {
    const dirty =
      '<svg><script>alert(1)</script><a href="javascript:alert(1)"><rect onclick="steal()" /></a></svg>'
    const clean = sanitizeSvg(dirty)
    expect(clean).not.toContain('<script')
    expect(clean).not.toContain('onclick')
    expect(clean).not.toContain('javascript:')
    // 图本身的结构要留下，否则清洗等于把图吃了。
    expect(clean).toContain('<rect')
    expect(clean).toContain('<svg')
  })
})

describe('主题与 id', () => {
  it('浅色用 default，其余一律深色', () => {
    expect(diagramThemeFor('light')).toBe('default')
    expect(diagramThemeFor('dark')).toBe('dark')
    expect(diagramThemeFor(undefined)).toBe('dark')
  })

  it('每次渲染拿到的 id 不同', () => {
    const ids = new Set([nextDiagramId(), nextDiagramId(), nextDiagramId()])
    expect(ids.size).toBe(3)
  })
})

describe('画不出来时说清哪一行、为什么', () => {
  // 实测报文：`got 'PS'` 是圆括号起始符，出在 `A[PilotLogo(dev)]` 这类节点文字上。
  // 前三行是给读者看的上下文，最后一行是语法生成器的期望列表，对用户没意义。
  const parseError = new Error(
    [
      'Parse error on line 5:',
      '....ico/png · PilotLogo(dev) · 面板 dev 三件套]',
      '-----------------------^',
      'Expecting \'SQE\', \'DOUBLECIRCLEEND\', \'PE\', \'-)\', \'STADIUMEND\', \'SUBROUTINEEND\', \'PIPE\', \'CYLINDEREND\', \'DIAMOND_STOP\', \'TAGEND\', \'TRAPEND\', \'INVTRAPEND\', \'UNICODE_TEXT\', \'TEXT\', \'TAGSTART\', got \'PS\'',
    ].join('\n'),
  )
  const broken = [
    'graph LR',
    '  A[共享几何] --> B[产品版: 白点]',
    '  A --> C[开发版: 绿点]',
    '  B --> D[icon.ico/png]',
    '  C --> E[PilotLogo(dev) · 面板 dev 三件套]',
  ].join('\n')

  it('把未加引号的括号归到出问题的那一行上', () => {
    expect(describeDiagramFailure(parseError, broken)).toEqual({ line: 5, cause: 'unquoted-paren' })
  })

  it('双引号里的括号是字面文字，不再报括号问题', () => {
    const quoted = broken.replace(
      'E[PilotLogo(dev) · 面板 dev 三件套]',
      'E["PilotLogo(dev) · 面板 dev 三件套"]',
    )
    expect(describeDiagramFailure(parseError, quoted)).toEqual({ line: 5, cause: 'unknown' })
  })

  it('别的语法错只保留行号，不硬套括号建议', () => {
    const other = new Error('Parse error on line 2:\n  A -->\nExpecting TEXT')
    expect(describeDiagramFailure(other, 'graph LR\n  A -->')).toEqual({ line: 2, cause: 'unknown' })
  })

  it('行号超出源码长度或报错没有行号时，退回 unknown 而不是猜', () => {
    expect(describeDiagramFailure(new Error('Parse error on line 99:'), broken)).toEqual({
      line: 99,
      cause: 'unknown',
    })
    expect(describeDiagramFailure(new Error('No diagram type detected'), broken).cause).toBe('unknown')
    expect(describeDiagramFailure(new Error('No diagram type detected'), broken).line).toBeNull()
  })

  // 提示里写的约束是「括号或竖线都要加引号」，归因必须认得竖线，否则用户只看到
  // 一句 `Parse error on line 2:`，与提示口径也不一致。
  const pipeError = new Error('Parse error on line 2:\n  A[左|右] --> B[尾]\n  ^')

  it('节点文字里未加引号的竖线也归到 unquoted-pipe', () => {
    expect(describeDiagramFailure(pipeError, 'graph TD\n  A[左|右] --> B[尾]')).toEqual({
      line: 2,
      cause: 'unquoted-pipe',
    })
    // 花括号里的节点文字同理。
    expect(describeDiagramFailure(pipeError, 'graph TD\n  A{a|b} --> B[尾]')).toEqual({
      line: 2,
      cause: 'unquoted-pipe',
    })
  })

  it('边标签的竖线是合法语法，不被当成「该加引号」', () => {
    // `A -->|是| B` 的竖线是边标签分隔符，加引号反而是错的。
    expect(describeDiagramFailure(pipeError, 'graph TD\n  A -->|是| B')).toEqual({
      line: 2,
      cause: 'unknown',
    })
  })

  it('已经用双引号包好的括号与竖线都不再判为语法问题', () => {
    expect(describeDiagramFailure(pipeError, 'graph TD\n  A["左|右"] --> B[尾]')).toEqual({
      line: 2,
      cause: 'unknown',
    })
  })

  it('抛出来的不是 Error 时也不炸', () => {
    expect(describeDiagramFailure('boom', 'graph LR')).toEqual({ line: null, cause: 'unknown' })
    expect(describeDiagramFailure(undefined, 'graph LR')).toEqual({ line: null, cause: 'unknown' })
  })
})

describe('末尾退让候选', () => {
  // 模型把图最后一条语句写残时，mermaid 会连整张图都拒绝；但要报的行号等于
  // 总行数加一，指不到具体哪一行（实测：39 行报 line 40）。所以只能从末尾逐行退。
  const source = 'flowchart LR\n  A --> B\n  B --> C\n  C --> D["残'

  it('第一项是原文，之后每次去掉末尾一行', () => {
    expect(tailTrimCandidates(source)).toEqual([
      source,
      'flowchart LR\n  A --> B\n  B --> C',
      'flowchart LR\n  A --> B',
    ])
  })

  it('保留图种声明那一行，不会退到空', () => {
    for (const candidate of tailTrimCandidates('flowchart LR\n  A --> B\n  B --> C')) {
      expect(candidate.split('\n')[0]).toBe('flowchart LR')
      expect(candidate.trim()).not.toBe('')
    }
  })

  it('退让次数有上限，不会把图退成一行', () => {
    const long = ['flowchart LR', ...Array.from({ length: 12 }, (_, i) => `  A${i} --> A${i + 1}`)]
    const candidates = tailTrimCandidates(long.join('\n'), 3)
    expect(candidates).toHaveLength(4)
    expect(candidates[3]?.split('\n')).toHaveLength(10)
  })

  it('单行源码只有原文一个候选', () => {
    expect(tailTrimCandidates('flowchart LR')).toEqual(['flowchart LR'])
    expect(tailTrimCandidates('')).toEqual([''])
  })
})

describe('接入链路', () => {
  const markdown = read('src', 'renderer', 'src', 'components', 'Markdown.tsx')
  const canvas = read('src', 'renderer', 'src', 'components', 'MermaidDiagram.tsx')
  it('代码块把认出的图交给画布，并留一条退回源码的路', () => {
    expect(markdown).toContain('shouldRenderDiagram')
    expect(markdown).toContain('<DiagramCanvas')
    expect(markdown).toContain('diagramSource(code, lang, meta)')
    expect(markdown).toContain('setShowSource(true)')
    // 导出 PDF / Word 时按钮不跟着进文件。
    expect(markdown).toContain('data-export-skip')
  })

  it('画布按需加载 mermaid，并限制在 strict 安全级别', () => {
    expect(canvas).toContain("await import('mermaid')")
    expect(canvas).toContain("securityLevel: 'strict'")
    expect(canvas).toContain('sanitizeSvg')
  })

  it('画不出来时把原因归类，并提到具体行号', () => {
    // 报错原文是 `Expecting 'SQE', 'DOUBLECIRCLEEND', … got 'PS'`，直接给用户看
    // 等于没有提示；界面要的是「第几行、该改什么」。
    expect(canvas).toContain('describeDiagramFailure')
    expect(canvas).toContain('unquoted-paren')
    expect(canvas).toContain('unquoted-pipe')
    expect(canvas).toContain('用双引号包起来即可')
  })

  it('会话与文档预览共用同一个 Markdown 组件', () => {
    const rows = read('src', 'renderer', 'src', 'components', 'chat', 'message-rows.tsx')
    const preview = read('src', 'renderer', 'src', 'components', 'FilePreviewBody.tsx')
    // 会话气泡多传一个 sections（顶部目录条），文档预览不带：两者必须是同一个
    // 组件，而不是各写一份渲染器。
    // 会话气泡还可能多传行内路径回调（onOpenPath）等 prop，所以只断言「同一个
    // 组件 + content 之后紧跟 sections」，不锁死 props 列表。
    expect(rows).toMatch(/<Markdown content=\{message\.content\} sections[^\n]*\/>/)
    expect(preview).toContain("from './Markdown'")
  })
})

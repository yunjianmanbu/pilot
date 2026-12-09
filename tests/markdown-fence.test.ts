import { describe, expect, it } from 'vitest'
import { repairUnclosedFence } from '../src/renderer/src/markdown-fence'

/**
 * 未闭合围栏的修复。
 *
 * 真实故障的形态（会话 `系统优化-1`）：模型写了一张 flowchart，漏了结尾的 ```，
 * 于是图后面一千多字的正文全被 markdown 当成图源码，mermaid 报
 * `Parse error on line 40`，用户同时失去图和正文。这里守的就是「正文要回到
 * 正文位置、图块要能单独解析」。
 */
const broken = [
  '当前核验走的是本地规则。',
  '',
  '```mermaid',
  'flowchart LR',
  '    A["开始"] --> B["核验"]',
  '    B --> C["结论被降级',
  '',
  '结论落库三件事（MkBizServiceImpl.java:401-424）：',
  '1. `mk_verify_ent` 插一条核验记录',
  '',
  '## 结果：本地配置现状',
  '',
  '| 项 | 现状 |',
  '|---|---|',
  '| key | 未配置 |',
].join('\n')

const repairedBroken = [
  '当前核验走的是本地规则。',
  '',
  '```mermaid',
  'flowchart LR',
  '    A["开始"] --> B["核验"]',
  '    B --> C["结论被降级',
  '```',
  '',
  '结论落库三件事（MkBizServiceImpl.java:401-424）：',
  '1. `mk_verify_ent` 插一条核验记录',
  '',
  '## 结果：本地配置现状',
  '',
  '| 项 | 现状 |',
  '|---|---|',
  '| key | 未配置 |',
].join('\n')

describe('未闭合围栏的修复', () => {
  it('把图后面那段正文挪出围栏，并补上闭合标记', () => {
    const result = repairUnclosedFence(broken)
    expect(result.repaired).toBe(true)
    expect(result.content).toBe(repairedBroken)
    // 挪出去的是空行之后那 8 行正文，不是只截掉一两行。
    expect(result.movedLines).toBe(8)
  })

  it('闭合正常的文档一个字符都不改', () => {
    const ok = '前言\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n## 结果\n\n正文'
    const result = repairUnclosedFence(ok)
    expect(result.repaired).toBe(false)
    expect(result.content).toBe(ok)
  })

  it('正文边界不成立时只在末尾补标记，不猜着截断', () => {
    // 图里只有一个节点行，后面没有空行隔开的正文：只补标记。
    const source = '```mermaid\nflowchart LR\n  A --> B'
    const result = repairUnclosedFence(source)
    expect(result.repaired).toBe(true)
    expect(result.movedLines).toBe(0)
    expect(result.content).toBe('```mermaid\nflowchart LR\n  A --> B\n```')
  })

  it('非图语言的未闭合围栏只补标记，绝不从中间截断代码', () => {
    const source = '```python\nprint(1)\n\n## 这不是标题\nvalue = 2'
    const result = repairUnclosedFence(source)
    expect(result.repaired).toBe(true)
    expect(result.movedLines).toBe(0)
    expect(result.content).toBe(source + '\n```')
  })

  it('裸围栏但首行是图种声明，同样按图处理', () => {
    const source = '```\ngraph LR\n  A --> B\n\n这段说明不是图。\n第二行也是说明。'
    const result = repairUnclosedFence(source)
    expect(result.content).toBe('```\ngraph LR\n  A --> B\n```\n\n这段说明不是图。\n第二行也是说明。')
  })

  it('波浪号围栏用同样的字符补闭合', () => {
    const source = '~~~mermaid\nflowchart TD\n  A --> B\n\n这里是正文段落。\n还有一行。'
    const result = repairUnclosedFence(source)
    expect(result.content).toBe('~~~mermaid\nflowchart TD\n  A --> B\n~~~\n\n这里是正文段落。\n还有一行。')
  })

  it('只有一两行像正文时不截断，宁可按原样补标记', () => {
    const source = '```mermaid\nflowchart LR\n  A --> B\n\n就一行'
    const result = repairUnclosedFence(source)
    expect(result.movedLines).toBe(0)
    expect(result.content).toBe('```mermaid\nflowchart LR\n  A --> B\n\n就一行\n```')
  })
})

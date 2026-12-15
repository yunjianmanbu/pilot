import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * 专员面板与「全能员工」记录模型的一致性。
 *
 * 面板是渲染层里唯一能把九道能力门关掉的地方，它的清单不能和
 * `shared/types.ts` 的 `SpecialistCapability` 漂移：类型里加了一项而面板没列，
 * 用户就无从开关那一路，界面还看不出来哪里少了。这里直接读两份源码比对，
 * 因为一旦引入组件渲染测试就得 mock 整份 `window.pilot` 快照，成本远超收益。
 */

const PANEL = readFileSync(
  new URL('../src/renderer/src/components/SpecialistsPanel.tsx', import.meta.url),
  'utf8',
)
const TYPES = readFileSync(new URL('../src/shared/types.ts', import.meta.url), 'utf8')
// 能力说明与种类文案搬到了 specialist-labels.ts（面板与工作台共用），
// 所以文案要从那里读；面板只负责按顺序列出能力门。
const LABELS = readFileSync(
  new URL('../src/renderer/src/components/specialist-labels.ts', import.meta.url),
  'utf8',
)

/** 从 `export type SpecialistCapability = "a" | "b"` 里取出全部字面量。 */
function capabilityUnion(): string[] {
  const block = /export type SpecialistCapability =([\s\S]*?);/.exec(TYPES)?.[1] ?? ''
  return [...block.matchAll(/"([a-z-]+)"/g)].map((match) => match[1]!)
}

/** 面板里 `CAPABILITY_ORDER` 的排列顺序。 */
function panelOrder(): string[] {
  const block = /const CAPABILITY_ORDER: SpecialistCapability\[\] = \[([\s\S]*?)\]/.exec(PANEL)?.[1] ?? ''
  return [...block.matchAll(/'([a-z-]+)'/g)].map((match) => match[1]!)
}

describe('专员面板的能力门', () => {
  it('lists every capability the record model knows about', () => {
    const union = capabilityUnion()
    expect(union.length).toBeGreaterThan(0)
    expect(new Set(panelOrder())).toEqual(new Set(union))
  })

  it('gives each capability a Chinese explanation', () => {
    const union = capabilityUnion()
    const cases = [...LABELS.matchAll(/case '([a-z-]+)':\s*\n\s*return t\('([^']+)'\)/g)].map(
      (match) => ({ id: match[1]!, copy: match[2]! }),
    )
    for (const capability of union) {
      const row = cases.find((entry) => entry.id === capability)
      expect(row, `能力门 ${capability} 没有中文说明`).toBeTruthy()
      expect(row!.copy.length).toBeGreaterThan(1)
    }
  })

  it('keeps the copy in one place, shared by panel and workbench', () => {
    // 面板与工作台都从 specialist-labels 取文案；面板里再写一份 switch 就会两处说错。
    expect(PANEL).toContain("from './specialist-labels'")
    expect(PANEL).not.toMatch(/case 'tools':\s*\n\s*return t\(/)
  })
})

describe('专员面板的主仓库', () => {
  it('creates a specialist without a primary root', () => {
    // 新建校验只拦名称：主仓库留空 = 自建专属工作区，不该拦人。
    expect(PANEL).not.toContain('!form.primaryRoot.trim()')
    expect(PANEL).toContain('留空即自建工作区')
  })

  it('never pre-fills an existing workspace path in the new form', () => {
    // 输入框里写死一个绝对路径（曾经是本仓库路径），用户会读成「默认选中了已有工作区」。
    // 新建表单的初值必须是空串，占位只能是一句中性的提示。
    const emptyForm = /const EMPTY_FORM: FormState = \{([\s\S]*?)\}/.exec(PANEL)?.[1] ?? ''
    expect(emptyForm).toContain("primaryRoot: ''")
    expect(PANEL).not.toMatch(/placeholder=["{][^\n]*[A-Za-z]:\\\\/)
  })

  it('shows an unanchored label instead of a blank path', () => {
    expect(PANEL).toContain('未锚定 · 全能员工')
    // 旧的「唯一的可写根」是产品锚点措辞，已随批次 1 的记录模型一起废掉。
    expect(PANEL).not.toContain('唯一的可写根')
  })

  it('defaults new specialists to the generalist kind', () => {
    const emptyForm = /const EMPTY_FORM: FormState = \{([\s\S]*?)\}/.exec(PANEL)?.[1] ?? ''
    expect(emptyForm).toContain("kind: 'general'")
    expect(emptyForm).toContain('capabilities: [...CAPABILITY_ORDER]')
  })
})

import { describe, expect, it } from 'vitest'
import { normalizeFrontmatterKey, parseSkillMarkdown } from '../src/main/agent/skills'

/**
 * 技能的 frontmatter 是模型判断「要不要用这条技能」的唯一依据：系统提示里
 * 只列出 name + description + when_to_use。一旦解析退化成单个字符，技能
 * 依然存在、依然能被 use_skill 读到，但模型永远不会被触发去用——表现就是
 * 用户说的「技能里已经写了，可是没被使用」。
 */
describe('SKILL.md frontmatter 解析', () => {
  it('单行 key: value', () => {
    const { meta, body } = parseSkillMarkdown(`---
name: zentao-flow
description: 禅道用例与缺陷的自动化流程
when_to_use: 用户提到禅道、用例、缺陷单时
---

## 步骤
1. 登录
`)
    expect(meta.name).toBe('zentao-flow')
    expect(meta.description).toBe('禅道用例与缺陷的自动化流程')
    expect(meta.when_to_use).toBe('用户提到禅道、用例、缺陷单时')
    expect(body.startsWith('## 步骤')).toBe(true)
  })

  it('description: | 保留多行，并停在下一个顶层键上', () => {
    const { meta } = parseSkillMarkdown(`---
name: zentao-flow
description: |
  禅道功能自动化：建用例、提缺陷、跑回归。
  需要账号与项目 ID。
when_to_use: 处理禅道任务时
---

正文
`)
    expect(meta.description).toContain('禅道功能自动化')
    expect(meta.description).toContain('需要账号与项目 ID')
    expect((meta.description ?? '').split('\n')).toHaveLength(2)
    expect(meta.when_to_use).toBe('处理禅道任务时')
  })

  it('description: > 折叠成一行', () => {
    const { meta } = parseSkillMarkdown(`---
name: zentao-flow
description: >
  先建用例，
  再提缺陷。
when_to_use: 禅道任务
---

正文
`)
    expect(meta.description).toBe('先建用例， 再提缺陷。')
  })

  it('块标量不会把下一个键吞进值里', () => {
    const { meta } = parseSkillMarkdown(`---
name: a
description: |
  多行描述
name_alt: b
---

正文
`)
    expect(meta.description).toBe('多行描述')
    expect(meta.name_alt).toBe('b')
  })

  it('没有 frontmatter 时整段都是正文', () => {
    const { meta, body } = parseSkillMarkdown('## 直接写正文\n内容')
    expect(meta).toEqual({})
    expect(body).toBe('## 直接写正文\n内容')
  })

  it('键名拼法各异时归一到同一个键', () => {
    expect(normalizeFrontmatterKey('when_to_use')).toBe('when_to_use')
    expect(normalizeFrontmatterKey('when-to-use')).toBe('when_to_use')
    expect(normalizeFrontmatterKey('whenToUse')).toBe('when_to_use')
    expect(normalizeFrontmatterKey('When To Use')).toBe('when_to_use')
    expect(normalizeFrontmatterKey('  WHEN_TO_USE  ')).toBe('when_to_use')
  })

  it('嵌套在 metadata 里的键也被拼成可查的路径', () => {
    const { meta } = parseSkillMarkdown(`---
name: nested
description: 描述
metadata:
  when_to_use: 做嵌套任务时
  owner: team-a
---

正文
`)
    expect(meta['metadata.when_to_use']).toBe('做嵌套任务时')
    expect(meta['metadata.owner']).toBe('team-a')
    // 顶层键不受影响
    expect(meta.name).toBe('nested')
  })
})

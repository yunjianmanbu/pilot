import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SkillsService } from '../src/main/agent/skills'

/**
 * 技能只有被 SkillsService 读进 documents，才会出现在系统提示里、才能被
 * use_skill 读到。这里守的是「明明放在工作区里却读不到」的几种情形：
 * 中文目录名（手写技能最常见）、块标量写的 description、损坏的技能不能拖垮
 * 整个列表。
 */
let root = ''

async function makeWorkspace(files: Record<string, string>): Promise<string> {
  root = await mkdtemp(join(tmpdir(), 'pilot-skill-'))
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, '.pilot', 'skills', rel)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = ''
})

describe('工作区技能加载', () => {
  it('中文目录名的技能也能列出，并且元数据可读', async () => {
    const workspace = await makeWorkspace({
      '禅道功能自动化/SKILL.md': `---
name: 禅道功能自动化
description: |
  禅道用例与缺陷单的自动化流程。
  需要账号、项目 ID 与测试环境地址。
when_to_use: 用户提到禅道、提缺陷、跑用例时
---

## 步骤
1. 登录
`,
    })
    const service = new SkillsService(workspace)
    const list = await service.load()
    expect(list.map((skill) => skill.name)).toEqual(['禅道功能自动化'])
    expect(list[0]!.description).toContain('禅道用例与缺陷单')
    expect(list[0]!.whenToUse).toContain('用户提到禅道')
    expect(service.read('禅道功能自动化')?.body.startsWith('## 步骤')).toBe(true)
  })

  it('ASCII 目录名照旧加载，坏技能不影响其他技能', async () => {
    const workspace = await makeWorkspace({
      'excel-workbooks/SKILL.md': `---
name: excel-workbooks
description: 生成与读取 .xlsx
---

正文
`,
      'wrong name with spaces/SKILL.md': `---
description: 目录名带空格
---

正文
`,
      'broken/SKILL.md': 'not frontmatter at all',
    })
    const service = new SkillsService(workspace)
    const names = (await service.load()).map((skill) => skill.name).sort()
    // 目录名带空格的被跳过；broken 没有 frontmatter 也能作为正文技能加载。
    expect(names).toEqual(['broken', 'excel-workbooks'])
  })

  it('外部来源的不同键名拼法都能读出触发条件', async () => {
    const workspace = await makeWorkspace({
      'a/SKILL.md': `---
name: a
description: 甲技能
when-to-use: 用户要做甲时
---

正文
`,
      'b/SKILL.md': `---
name: b
description: 乙技能
whenToUse: 用户要做乙时
---

正文
`,
      'c/SKILL.md': `---
name: c
summary: 丙的描述
When To Use: 用户要做丙时
---

正文
`,
      'd/SKILL.md': `---
name: d
description: 丁技能
metadata:
  when_to_use: 用户要做丁时
---

正文
`,
      'e/SKILL.md': `---
name: e
description: 戊技能
triggers: 用户说戊、要跑戊时
---

正文
`,
    })
    const list = await new SkillsService(workspace).load()
    const byName = new Map(list.map((skill) => [skill.name, skill]))
    expect(byName.get('a')?.whenToUse).toBe('用户要做甲时')
    expect(byName.get('b')?.whenToUse).toBe('用户要做乙时')
    expect(byName.get('c')?.whenToUse).toBe('用户要做丙时')
    expect(byName.get('c')?.description).toBe('丙的描述')
    expect(byName.get('d')?.whenToUse).toBe('用户要做丁时')
    expect(byName.get('e')?.whenToUse).toBe('用户说戊、要跑戊时')
  })

  it('没有 .pilot/skills 目录时返回空列表而不报错', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'pilot-skill-empty-'))
    root = workspace
    const service = new SkillsService(workspace)
    await expect(service.load()).resolves.toEqual([])
  })
})

describe('全局技能目录', () => {
  /** 全局目录 = userData/skills，与工作区的 `.pilot/skills` 结构相同。 */
  async function makeGlobal(files: Record<string, string>): Promise<string> {
    const globalRoot = await mkdtemp(join(tmpdir(), 'pilot-global-skill-'))
    for (const [rel, content] of Object.entries(files)) {
      const target = join(globalRoot, rel)
      await mkdir(join(target, '..'), { recursive: true })
      await writeFile(target, content, 'utf8')
    }
    return globalRoot
  }

  it('全局技能会与工作区技能合并，并标出来源', async () => {
    const workspace = await makeWorkspace({
      'excel-workbooks/SKILL.md': `---
name: excel-workbooks
description: 工作区里的表格技能
---

正文
`,
    })
    const globalRoot = await makeGlobal({
      '禅道功能自动化/SKILL.md': `---
name: 禅道功能自动化
description: 跟着人走的禅道技能
when_to_use: 用户提到禅道时
---

正文
`,
    })
    try {
      const service = new SkillsService(workspace, globalRoot)
      const list = await service.load()
      const byName = new Map(list.map((skill) => [skill.name, skill]))
      expect([...byName.keys()].sort()).toEqual(['excel-workbooks', '禅道功能自动化'])
      expect(byName.get('excel-workbooks')?.scope).toBe('workspace')
      expect(byName.get('禅道功能自动化')?.scope).toBe('global')
      expect(byName.get('禅道功能自动化')?.whenToUse).toBe('用户提到禅道时')
      // 正文与真实位置都要能拿到：面板显示绝对路径，use_skill 读同一份。
      const doc = service.read('禅道功能自动化')!
      expect(doc.body.startsWith('正文')).toBe(true)
      expect(service.filePath(doc)).toBe(join(globalRoot, '禅道功能自动化', 'SKILL.md'))
    } finally {
      await rm(globalRoot, { recursive: true, force: true })
    }
  })

  it('同名时工作区的那份胜出', async () => {
    const workspace = await makeWorkspace({
      'release/SKILL.md': `---
name: release
description: 本项目的发版流程
---

项目正文
`,
    })
    const globalRoot = await makeGlobal({
      'release/SKILL.md': `---
name: release
description: 全局的发版流程
---

全局正文
`,
    })
    try {
      const service = new SkillsService(workspace, globalRoot)
      const list = await service.load()
      expect(list).toHaveLength(1)
      expect(list[0]!.scope).toBe('workspace')
      expect(service.read('release')?.body).toContain('项目正文')
    } finally {
      await rm(globalRoot, { recursive: true, force: true })
    }
  })

  it('全局目录不存在时只返回工作区技能', async () => {
    const workspace = await makeWorkspace({
      'only/SKILL.md': `---
name: only
description: 只有工作区这一条
---

正文
`,
    })
    const missing = join(tmpdir(), 'pilot-global-missing-does-not-exist')
    const list = await new SkillsService(workspace, missing).load()
    expect(list.map((skill) => skill.name)).toEqual(['only'])
    expect(list[0]!.scope).toBe('workspace')
  })

  it('也能读到 .claude/skills，且同名时 .pilot/skills 优先', async () => {
    const workspace = await makeWorkspace({
      'shared/SKILL.md': `---\nname: shared\ndescription: pilot 版\n---\n\npilot 正文\n`,
    })
    const compat = join(workspace, '.claude', 'skills', 'shared')
    await mkdir(compat, { recursive: true })
    await writeFile(
      join(compat, 'SKILL.md'),
      `---\nname: shared\ndescription: claude 版\n---\n\nclaude 正文\n`,
      'utf8',
    )
    const claudeOnly = join(workspace, '.claude', 'skills', 'from-claude')
    await mkdir(claudeOnly, { recursive: true })
    await writeFile(
      join(claudeOnly, 'SKILL.md'),
      `---\nname: from-claude\ndescription: 只有 claude 目录有\n---\n\n正文\n`,
      'utf8',
    )
    const list = await new SkillsService(workspace).load()
    expect(list.map((skill) => skill.name)).toEqual(['from-claude', 'shared'])
    expect(list.find((skill) => skill.name === 'shared')?.description).toBe('pilot 版')
  })
})

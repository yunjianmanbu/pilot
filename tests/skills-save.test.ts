/**
 * 面板里「手写一条 / 编辑技能」这条写盘路径。
 *
 * 以前新建技能只能把提示词丢给对话，等模型写完再看结果；`pilot:skills-save`
 * 让表单直接写 SKILL.md。这份测试盯住四件事：
 *   1. 写进去的是真文件（磁盘字节 + 冷启动的 SkillsService 能读到），不只是返回值；
 *   2. frontmatter 与正文按同一份规则生成，面板里填的描述 / 触发条件读得回来；
 *   3. 新建同名技能必须报错而不是静默覆盖——用户点「新建」却把旧的写没了，
 *      是最难发现的丢数据；
 *   4. 全局范围写到传入的技能根目录，不拼 `.pilot/skills`（那里拼不出来）。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SKILL_NAME_PATTERN, SkillsService, writeSkill, writeSkillDir } from '../src/main/agent/skills'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(dir)
  return dir
}

const draft = {
  name: 'weekly-report',
  description: '把本周提交整理成周报',
  whenToUse: '用户提到周报、本周进展或汇报时',
  body: '1. 先找出本周的提交\n2. 按项目分组\n3. 验证：每个项目都有提交链接',
}

describe('面板保存技能', () => {
  it('新建写入 .pilot/skills/<名字>/SKILL.md，冷启动能读回来', async () => {
    const workspace = await tempDir('pilot-skill-save-')
    const created = await writeSkill(workspace, draft)

    expect(created.overwritten).toBe(false)
    expect(created.path).toBe('.pilot/skills/weekly-report/SKILL.md')

    // 磁盘字节：frontmatter 三行 + 正文。
    const raw = await readFile(
      join(workspace, '.pilot', 'skills', 'weekly-report', 'SKILL.md'),
      'utf8',
    )
    expect(raw).toContain('name: weekly-report')
    expect(raw).toContain('description: 把本周提交整理成周报')
    expect(raw).toContain('when_to_use: 用户提到周报、本周进展或汇报时')
    expect(raw).toContain('2. 按项目分组')

    // 冷启动重读：新实例（等价于重启后的面板列表）。
    const service = new SkillsService(workspace)
    const list = await service.load()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      name: 'weekly-report',
      description: '把本周提交整理成周报',
      whenToUse: '用户提到周报、本周进展或汇报时',
      scope: 'workspace',
    })
    expect(service.read('weekly-report')?.body).toContain('3. 验证')
  })

  it('同名再新建报错且不改动旧内容；edit（overwrite）才替换', async () => {
    const workspace = await tempDir('pilot-skill-save-')
    await writeSkill(workspace, draft)
    const file = join(workspace, '.pilot', 'skills', 'weekly-report', 'SKILL.md')

    await expect(writeSkill(workspace, { ...draft, body: '另一个版本' })).rejects.toThrow(
      /already exists/,
    )
    expect(await readFile(file, 'utf8')).toContain('2. 按项目分组')

    const replaced = await writeSkill(workspace, { ...draft, body: '新的步骤', overwrite: true })
    expect(replaced.overwritten).toBe(true)
    const raw = await readFile(file, 'utf8')
    expect(raw).toContain('新的步骤')
    expect(raw).not.toContain('2. 按项目分组')
  })

  it('非法名字、空描述、空正文在写盘前就被拒，目录不会留下半个技能', async () => {
    const workspace = await tempDir('pilot-skill-save-')
    const invalid = [
      { ...draft, name: '../escape' },
      { ...draft, name: 'has space' },
      { ...draft, name: '' },
      { ...draft, description: '  ' },
      { ...draft, body: '\n\n' },
    ]
    for (const input of invalid) {
      await expect(writeSkill(workspace, input)).rejects.toThrow()
    }
    const service = new SkillsService(workspace)
    expect(await service.load()).toEqual([])
  })

  it('全局范围写到传入的技能根，不拼 .pilot/skills', async () => {
    const globalRoot = join(await tempDir('pilot-skill-global-'), 'skills')
    await mkdir(globalRoot, { recursive: true })

    const created = await writeSkillDir(globalRoot, { ...draft, name: '全局周报' })
    expect(created.path).toBe('全局周报/SKILL.md')

    const raw = await readFile(join(globalRoot, '全局周报', 'SKILL.md'), 'utf8')
    expect(raw).toContain('name: 全局周报')
    // 读侧规则允许中文目录名，所以面板列得出来。
    expect(SKILL_NAME_PATTERN.test('全局周报')).toBe(true)
  })

  it('已存在的技能文件在编辑后仍只保留一份 SKILL.md', async () => {
    const workspace = await tempDir('pilot-skill-save-')
    const dir = join(workspace, '.pilot', 'skills', 'weekly-report')
    await mkdir(dir, { recursive: true })
    // 手工建的技能（外部导入的形状）也要能被编辑覆盖。
    await writeFile(join(dir, 'SKILL.md'), '---\nname: weekly-report\ndescription: 旧的\n---\n\n旧正文\n', 'utf8')
    await writeFile(join(dir, 'notes.md'), '附属文件\n', 'utf8')

    await writeSkill(workspace, { ...draft, body: '改过的正文', overwrite: true })
    const service = new SkillsService(workspace)
    await service.load()
    expect(service.read('weekly-report')?.body).toContain('改过的正文')
    // 附属文件不因为改正文被删掉。
    expect(await readFile(join(dir, 'notes.md'), 'utf8')).toBe('附属文件\n')
  })
})

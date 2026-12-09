/**
 * 面板里「新建 / 编辑技能」走的落盘路径：`writeSkillDir`。
 *
 * 面板保存后模型下一轮就要能用上新技能，所以除了返回值，这里还要证明两件事：
 *   1. 磁盘上是标准 SKILL.md（frontmatter + 正文），换一次冷启动（新的
 *      SkillsService 实例）依然读得到；
 *   2. 同名技能不会静默覆盖——保存编辑必须显式带 `overwrite`，否则报错。
 * 名字带 `..` / 分隔符 / 点开头的一律拒绝，避免写到技能根目录之外。
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SkillsService, writeSkill, writeSkillDir } from '../src/main/agent/skills'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(dir)
  return dir
}

const draft = {
  name: 'release-note',
  description: '把本轮改动写成一段发布说明',
  whenToUse: '用户要求写发布说明时',
  body: '# 发布说明\n\n1. 列改动\n2. 给验证命令\n',
}

describe('面板新建技能', () => {
  it('写到 .pilot/skills/<name>/SKILL.md，冷启动后仍能读到', async () => {
    const workspace = await tempDir('pilot-skill-save-')

    const created = await writeSkill(workspace, draft)
    expect(created.name).toBe('release-note')
    expect(created.overwritten).toBe(false)
    expect(created.path).toBe('.pilot/skills/release-note/SKILL.md')

    const raw = await readFile(join(workspace, '.pilot', 'skills', 'release-note', 'SKILL.md'), 'utf8')
    expect(raw).toContain('name: release-note')
    expect(raw).toContain('description: 把本轮改动写成一段发布说明')
    expect(raw).toContain('when_to_use: 用户要求写发布说明时')
    expect(raw).toContain('1. 列改动')

    // 冷启动等价：全新实例只从磁盘读
    const service = new SkillsService(workspace)
    const list = await service.load()
    expect(list.map((skill) => skill.name)).toContain('release-note')
    const loaded = service.read('release-note')
    expect(loaded?.description).toBe('把本轮改动写成一段发布说明')
    expect(loaded?.whenToUse).toBe('用户要求写发布说明时')
    expect(loaded?.body).toContain('2. 给验证命令')
  })

  it('同名保存默认拒绝，overwrite=true 才替换旧正文', async () => {
    const workspace = await tempDir('pilot-skill-overwrite-')
    await writeSkill(workspace, draft)

    await expect(writeSkill(workspace, { ...draft, body: '# 新正文\n' })).rejects.toThrow(/already exists/)

    const raw = await readFile(join(workspace, '.pilot', 'skills', 'release-note', 'SKILL.md'), 'utf8')
    expect(raw).toContain('1. 列改动')

    const replaced = await writeSkill(workspace, { ...draft, body: '# 新正文\n', overwrite: true })
    expect(replaced.overwritten).toBe(true)
    const after = await readFile(join(workspace, '.pilot', 'skills', 'release-note', 'SKILL.md'), 'utf8')
    expect(after).toContain('# 新正文')
    expect(after).not.toContain('1. 列改动')
  })

  it('非法名字 / 空正文 / 空描述都拒绝，且不留下目录', async () => {
    const root = join(await tempDir('pilot-skill-bad-'), 'skills')
    for (const name of ['../escape', 'a/b', '.hidden', '']) {
      await expect(writeSkillDir(root, { ...draft, name })).rejects.toThrow(/Skill name must match/)
    }
    await expect(writeSkillDir(root, { ...draft, body: '   ' })).rejects.toThrow(/body must be a non-empty/)
    await expect(writeSkillDir(root, { ...draft, description: ' ' })).rejects.toThrow(
      /description must be a non-empty/,
    )
    expect(await readdirSafe(root)).toEqual([])
  })

  it('全局技能根同样能用（没有 .pilot 这一层）', async () => {
    const globalRoot = join(await tempDir('pilot-skill-global-'), 'skills')
    const created = await writeSkillDir(globalRoot, draft)
    expect(created.path).toBe('release-note/SKILL.md')
    const raw = await readFile(join(globalRoot, 'release-note', 'SKILL.md'), 'utf8')
    expect(raw).toContain('name: release-note')
  })
})

async function readdirSafe(dir: string): Promise<string[]> {
  try {
    const { readdir } = await import('node:fs/promises')
    return await readdir(dir)
  } catch {
    return []
  }
}

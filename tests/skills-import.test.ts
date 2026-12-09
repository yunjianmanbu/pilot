/**
 * 技能导入导出：兼容层 + 真落盘 + 往返。
 *
 * 这份测试盯着两条真实故障：
 *   1. 「导入提示成功、面板里没有、模型永远不触发」——外部技能的 name / description
 *      写法各家不同，兼容层必须把每一份都改写成读取侧认得的形状；
 *   2. 「导出再导入后内容变了」——包内形状是 `<name>/SKILL.md` 加附属文件，
 *      往返之后正文、触发条件、附属文件都要在。
 *
 * 落盘断言都走「写一次 → 读磁盘真实字节 → new SkillsService 重读」，否则只验证
 * 了内存里的返回值。
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { exportSkills, importSkills } from '../src/main/agent/skill-import'
import {
  draftFromSkillText,
  sanitizeSkillName,
  SKILL_TEXT_EXTENSIONS,
  skillArchiveName,
} from '../src/main/agent/skill-pack'
import { SKILL_NAME_PATTERN, SkillsService } from '../src/main/agent/skills'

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

/** 一个空工作区：`.pilot/skills` 由导入自己创建。 */
async function tempWorkspace(): Promise<string> {
  return tempDir('pilot-skill-import-')
}

describe('外部技能兼容层', () => {
  it('标准 SKILL.md 原样通过，不做任何改写说明', () => {
    const { draft, notes } = draftFromSkillText(
      [
        '---',
        'name: release',
        'description: Build and publish the desktop app',
        'when_to_use: when the user asks to release',
        '---',
        '',
        '# Release',
        '',
        'Run pnpm build, then upload.',
      ].join('\n'),
    )
    expect(draft?.name).toBe('release')
    expect(draft?.description).toBe('Build and publish the desktop app')
    expect(draft?.whenToUse).toBe('when the user asks to release')
    expect(draft?.body).toContain('Run pnpm build')
    expect(notes).toEqual([])
  })

  it('别名键与嵌套 metadata 都能认出来，名字被规范化', () => {
    const { draft, notes } = draftFromSkillText(
      [
        '---',
        'title: "Daily Standup (v2)"',
        'summary: 每天站会的汇报流程',
        'metadata:',
        '  when_to_use: 用户说「站会」时',
        '  tags: workflow',
        '---',
        '',
        '# 站会',
        '',
        '整理昨天的完成项。',
      ].join('\n'),
    )
    expect(draft?.name).toBe('daily-standup-v2')
    expect(draft?.declaredName).toBe('Daily Standup (v2)')
    expect(draft?.description).toBe('每天站会的汇报流程')
    expect(draft?.whenToUse).toBe('用户说「站会」时')
    // 改名与忽略字段都要在 notes 里说清：静默改写名字最伤人。
    expect(notes.some((note) => note.includes('daily-standup-v2'))).toBe(true)
    expect(notes.some((note) => note.includes('metadata.tags'))).toBe(true)
  })

  it('没有 frontmatter 时用一级标题当名字与描述', () => {
    const { draft, notes } = draftFromSkillText('# ZenTao Flow\n\n先建用例，再提缺陷。\n')
    expect(draft?.name).toBe('zentao-flow')
    expect(draft?.description).toBe('先建用例，再提缺陷。')
    expect(notes.some((note) => note.includes('一级标题'))).toBe(true)
  })

  it('既没有 frontmatter 也没有标题时依次退到目录名、文件名', () => {
    const fromDir = draftFromSkillText('先读需求，再改代码。', { dirName: 'code-review' })
    expect(fromDir.draft?.name).toBe('code-review')

    const fromFile = draftFromSkillText('先读需求，再改代码。', { fileName: 'triage.md' })
    expect(fromFile.draft?.name).toBe('triage-md')
  })

  it('中文键名与中文技能名原样可用', () => {
    const { draft } = draftFromSkillText(
      ['---', '名称: 周报', '描述: 按周整理进展', '使用场景: 用户要写周报时', '---', '', '汇总本周。'].join(
        '\n',
      ),
    )
    expect(draft?.name).toBe('周报')
    expect(SKILL_NAME_PATTERN.test(draft?.name ?? '')).toBe(true)
    expect(draft?.description).toBe('按周整理进展')
    expect(draft?.whenToUse).toBe('用户要写周报时')
  })

  it('开头的 frontmatter 没有闭合时按普通 Markdown 处理并提示', () => {
    const { draft, notes } = draftFromSkillText('---\nname: half\n\n正文还在下面。\n')
    expect(draft).not.toBeNull()
    expect(notes.some((note) => note.includes('没有闭合'))).toBe(true)
  })

  it('空文件与空正文都给出可读的原因，而不是写出一份空技能', () => {
    expect(draftFromSkillText('   \n').error).toBeTruthy()
    expect(draftFromSkillText('---\nname: only-meta\n---\n').error).toContain('没有正文')
  })

  it('任意怪名字都能压成读取侧认得的目录名', () => {
    const samples = ['My Skill (beta)', 'a/b', 'emoji 🚀 skill', '...', '技能 名称?!']
    for (const raw of samples) {
      const name = sanitizeSkillName(raw, 'fallback')
      expect(SKILL_NAME_PATTERN.test(name), `${raw} → ${name}`).toBe(true)
    }
    expect(sanitizeSkillName('  ')).toBe('imported-skill')
  })

  it('缺 description 用正文首段补，超长按读取上限截断', () => {
    const filled = draftFromSkillText('---\nname: node\n---\n\n第一段就是描述。\n\n第二段。\n')
    expect(filled.draft?.description).toBe('第一段就是描述。')

    const long = draftFromSkillText(`---\nname: node\n---\n\n${'长'.repeat(500)}\n`)
    expect(long.draft?.description).toHaveLength(300)
  })

  it('压缩包名在单条与多条时不同', () => {
    expect(skillArchiveName(['release'], '20261202')).toBe('release-skill.zip')
    expect(skillArchiveName(['a', 'b'], '20261202')).toBe('pilot-skills-20261202.zip')
  })

  it('可接受的文本扩展名包含 .md / .mdc / .txt', () => {
    expect([...SKILL_TEXT_EXTENSIONS]).toEqual(
      expect.arrayContaining(['.md', '.mdc', '.txt']),
    )
  })
})

describe('导入落盘', () => {
  it('导入一份非标准 .md：磁盘上是标准 SKILL.md，新实例能读回来', async () => {
    const root = await tempWorkspace()
    const source = await tempDir('pilot-skill-src-')
    const file = join(source, 'daily-standup.md')
    await writeFile(
      file,
      ['---', 'title: "Daily Standup"', '---', '', '# 站会', '', '整理昨天的完成项。'].join('\n'),
      'utf8',
    )

    const result = await importSkills({
      paths: [file],
      targetRoot: join(root, '.pilot', 'skills'),
      scope: 'workspace',
    })

    expect(result.conflicts).toEqual([])
    expect(result.skipped).toEqual([])
    expect(result.imported.map((item) => item.name)).toEqual(['daily-standup'])
    expect(result.sources).toEqual([file])

    // 磁盘字节：「写进去的确实是标准 frontmatter」，不是原文件照抄。
    const written = await readFile(
      join(root, '.pilot', 'skills', 'daily-standup', 'SKILL.md'),
      'utf8',
    )
    expect(written.startsWith('---\nname: daily-standup\n')).toBe(true)
    expect(written).toContain('description: 整理昨天的完成项。')
    expect(written).toContain('整理昨天的完成项。')

    // 冷启动等价：换一个实例从磁盘重新加载，面板与系统提示都读这一份。
    const service = new SkillsService(root)
    const loaded = await service.load()
    const summary = loaded.find((item) => item.name === 'daily-standup')
    expect(summary?.scope).toBe('workspace')
    expect(summary?.description).toBe('整理昨天的完成项。')
    expect(service.read('daily-standup')?.body).toContain('# 站会')
  })

  it('同名技能默认不覆盖：先报冲突，磁盘内容仍是旧的', async () => {
    const root = await tempWorkspace()
    const targetRoot = join(root, '.pilot', 'skills')
    const source = await tempDir('pilot-skill-src-')
    const file = join(source, 'notes.md')
    await writeFile(file, '---\nname: notes\ndescription: 旧描述\n---\n\n旧正文\n', 'utf8')

    await importSkills({ paths: [file], targetRoot, scope: 'workspace' })
    await writeFile(file, '---\nname: notes\ndescription: 新描述\n---\n\n新正文\n', 'utf8')

    const second = await importSkills({ paths: [file], targetRoot, scope: 'workspace' })
    expect(second.imported).toEqual([])
    expect(second.conflicts).toEqual(['notes'])

    const kept = await readFile(join(targetRoot, 'notes', 'SKILL.md'), 'utf8')
    expect(kept).toContain('旧描述')
    expect(kept).not.toContain('新描述')
  })

  it('用户确认覆盖后 replaced 为 true，正文换成新的', async () => {
    const root = await tempWorkspace()
    const targetRoot = join(root, '.pilot', 'skills')
    const source = await tempDir('pilot-skill-src-')
    const file = join(source, 'notes.md')
    await writeFile(file, '---\nname: notes\ndescription: 旧描述\n---\n\n旧正文\n', 'utf8')
    await importSkills({ paths: [file], targetRoot, scope: 'workspace' })

    await writeFile(file, '---\nname: notes\ndescription: 新描述\n---\n\n新正文\n', 'utf8')
    const again = await importSkills({
      paths: [file],
      targetRoot,
      scope: 'workspace',
      overwrite: true,
    })
    expect(again.imported[0]?.replaced).toBe(true)
    expect(await readFile(join(targetRoot, 'notes', 'SKILL.md'), 'utf8')).toContain('新描述')
  })

  it('zip 包：目录 + SKILL.md + 附属文件，附属文件一起落盘', async () => {
    const root = await tempWorkspace()
    const source = await tempDir('pilot-skill-zip-')
    const zip = new JSZip()
    zip.file(
      'release/SKILL.md',
      ['---', 'description: 发版流程', '---', '', '读 release/SKILL.md，再看 steps.md。'].join('\n'),
    )
    zip.file('release/steps.md', '1. 打包\n2. 上传\n')
    zip.file('__MACOSX/._junk', 'x')
    const zipPath = join(source, 'skills.zip')
    await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

    const result = await importSkills({
      paths: [zipPath],
      targetRoot: join(root, '.pilot', 'skills'),
      scope: 'workspace',
    })

    expect(result.imported.map((item) => item.name)).toEqual(['release'])
    expect(
      await readFile(join(root, '.pilot', 'skills', 'release', 'steps.md'), 'utf8'),
    ).toContain('1. 打包')
    const service = new SkillsService(root)
    await service.load()
    expect(service.read('release')?.resources).toEqual(['steps.md'])
  })

  it('.claude/skills 形状的目录也能整目录导入', async () => {
    const root = await tempWorkspace()
    const source = await tempDir('pilot-skill-dir-')
    const skillDir = join(source, '.claude', 'skills', 'triage')
    await mkdir(skillDir, { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: triage\ndescription: 分诊\n---\n\n看日志、判优先级。\n',
      'utf8',
    )

    const result = await importSkills({
      paths: [source],
      targetRoot: join(root, '.pilot', 'skills'),
      scope: 'workspace',
    })
    expect(result.imported.map((item) => item.name)).toEqual(['triage'])
  })

  it('不支持的扩展名被跳过并说明原因，其余照常导入', async () => {
    const root = await tempWorkspace()
    const source = await tempDir('pilot-skill-mixed-')
    const pdf = join(source, 'spec.pdf')
    const md = join(source, 'ok.md')
    await writeFile(pdf, 'not really a pdf', 'utf8')
    await writeFile(md, '---\nname: ok\ndescription: 能导入\n---\n\n正文\n', 'utf8')

    const result = await importSkills({
      paths: [pdf, md],
      targetRoot: join(root, '.pilot', 'skills'),
      scope: 'workspace',
    })
    expect(result.imported.map((item) => item.name)).toEqual(['ok'])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]?.reason).toContain('不支持')
  })

  it('zip 里带 .. 的条目不会写到技能目录之外', async () => {
    const root = await tempWorkspace()
    const source = await tempDir('pilot-skill-evil-')
    const zip = new JSZip()
    zip.file('evil/SKILL.md', '---\nname: evil\ndescription: 越界\n---\n\n正文\n')
    zip.file('../escaped.md', '不应该出现在磁盘上')
    const zipPath = join(source, 'evil.zip')
    await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

    await importSkills({
      paths: [zipPath],
      targetRoot: join(root, '.pilot', 'skills'),
      scope: 'workspace',
    })
    expect(existsSync(join(root, '.pilot', 'escaped.md'))).toBe(false)
    expect(existsSync(join(root, 'escaped.md'))).toBe(false)
  })
})

describe('导出与往返', () => {
  it('导出 zip 内含每条一个目录 + 附属文件，导回另一处内容一致', async () => {
    const root = await tempWorkspace()
    const skillDir = join(root, '.pilot', 'skills', 'alpha')
    await mkdir(skillDir, { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      ['---', 'name: alpha', 'description: 第一条', 'when_to_use: 用户说 alpha 时', '---', '', '# Alpha', '', '正文第一行。'].join(
        '\n',
      ),
      'utf8',
    )
    await writeFile(join(skillDir, 'reference.md'), '参考资料\n', 'utf8')

    const out = await tempDir('pilot-skill-export-')
    const zipPath = join(out, 'bundle.zip')
    const exported = await exportSkills({
      skills: [{ name: 'alpha', dir: skillDir }],
      targetPath: zipPath,
    })
    expect(exported.count).toBe(1)
    expect(exported.skills).toEqual(['alpha'])
    expect(exported.bytes).toBeGreaterThan(0)

    // 包内形状：别的 agent 也按「目录 + SKILL.md」找技能。
    const bundle = await JSZip.loadAsync(await readFile(zipPath))
    const entryNames = Object.values(bundle.files)
      .filter((entry) => !entry.dir)
      .map((entry) => entry.name)
      .sort()
    expect(entryNames).toEqual(['alpha/SKILL.md', 'alpha/reference.md'])

    // 往返：导进另一个工作区，冷启动实例能读到同一份内容。
    const other = await tempWorkspace()
    const back = await importSkills({
      paths: [zipPath],
      targetRoot: join(other, '.pilot', 'skills'),
      scope: 'workspace',
    })
    expect(back.imported.map((item) => item.name)).toEqual(['alpha'])
    expect(back.imported[0]?.notes).toEqual([])

    const service = new SkillsService(other)
    await service.load()
    const doc = service.read('alpha')
    expect(doc?.description).toBe('第一条')
    expect(doc?.whenToUse).toBe('用户说 alpha 时')
    expect(doc?.body).toContain('正文第一行。')
    expect(doc?.resources).toEqual(['reference.md'])
  })

  it('没有可导出的技能时直接报错，不写空包', async () => {
    const out = await tempDir('pilot-skill-empty-')
    await expect(
      exportSkills({ skills: [], targetPath: join(out, 'none.zip') }),
    ).rejects.toThrow('没有可导出的技能')
  })

  it('目录里没有 SKILL.md 时不会把它当成技能打包', async () => {
    const root = await tempWorkspace()
    const broken = join(root, '.pilot', 'skills', 'broken')
    await mkdir(broken, { recursive: true })
    await writeFile(join(broken, 'notes.md'), '只有笔记\n', 'utf8')
    const out = await tempDir('pilot-skill-broken-')
    await expect(
      exportSkills({ skills: [{ name: 'broken', dir: broken }], targetPath: join(out, 'b.zip') }),
    ).rejects.toThrow('没有 SKILL.md')
  })
})

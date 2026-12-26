import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  compareSkillVersions,
  ensureBuiltinSkills,
  installSkill,
  isTrustedSkillUrl,
  listSkillMarket,
  parseSkillIndex,
  pruneLegacyWorkspaceSkills,
  readInstalledSkills,
  resetEnsureCache,
  sha256Hex,
  workspaceSkillsRoot,
  type SkillIndex,
} from '../src/main/agent/skills-market'
import { parseSkillMarkdown, SkillsService } from '../src/main/agent/skills'

const cleanups: string[] = []

afterEach(async () => {
  resetEnsureCache()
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

function skillBody(name: string, description: string, body = '# Steps\nDo the thing.'): string {
  return ['---', `name: ${name}`, 'version: 1.0.0', `description: ${description}`, '---', '', body].join('\n')
}

/** 造一个内置技能包目录，索引里的 sha256 与正文一致。 */
async function builtinPack(
  skills: Array<{ name: string; description: string; version?: string; text?: string }>,
): Promise<string> {
  const root = await tempDir('pilot-skills-pack-')
  const index: SkillIndex = { schema: 1, skills: [] }
  for (const skill of skills) {
    const text = skill.text ?? skillBody(skill.name, skill.description)
    await mkdir(join(root, skill.name), { recursive: true })
    await writeFile(join(root, skill.name, 'SKILL.md'), text, 'utf8')
    index.skills.push({
      name: skill.name,
      title: skill.name,
      description: skill.description,
      version: skill.version ?? '1.0.0',
      tags: ['office'],
      sha256: sha256Hex(text),
      bodyUrl: `./${skill.name}/SKILL.md`,
    })
  }
  await writeFile(join(root, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf8')
  return root
}

describe('parseSkillIndex', () => {
  it('rejects a bad schema, bad names, duplicate names and a malformed sha', () => {
    expect(() => parseSkillIndex('{')).toThrow(/不是合法 JSON/)
    expect(() => parseSkillIndex('{"schema":2,"skills":[]}')).toThrow(/schema/)
    expect(() => parseSkillIndex('{"schema":1,"skills":[]}')).toThrow(/没有 skills/)
    expect(() =>
      parseSkillIndex(
        `{"schema":1,"skills":[{"name":"Bad Name","description":"x","sha256":"${'a'.repeat(64)}","bodyUrl":"./a"}]}`,
      ),
    ).toThrow(/名称不合法/)
    expect(() =>
      parseSkillIndex(
        `{"schema":1,"skills":[{"name":"a","description":"x","sha256":"short","bodyUrl":"./a"}]}`,
      ),
    ).toThrow(/sha256/)
    expect(() =>
      parseSkillIndex(
        `{"schema":1,"skills":[{"name":"a","description":"x","sha256":"${'a'.repeat(64)}","bodyUrl":"./a"},{"name":"a","description":"y","sha256":"${'b'.repeat(64)}","bodyUrl":"./b"}]}`,
      ),
    ).toThrow(/两次/)
  })

  it('keeps when_to_use and tags', () => {
    const index = parseSkillIndex(
      JSON.stringify({
        schema: 1,
        skills: [
          {
            name: 'word',
            title: 'Word',
            description: 'docx',
            when_to_use: 'writing docs',
            version: '1.2.0',
            tags: ['office', 'word'],
            sha256: 'a'.repeat(64),
            bodyUrl: './word/SKILL.md',
          },
        ],
      }),
    )
    expect(index.skills[0]).toMatchObject({
      name: 'word',
      whenToUse: 'writing docs',
      version: '1.2.0',
      tags: ['office', 'word'],
    })
  })
})

describe('isTrustedSkillUrl', () => {
  it('only accepts https on an exactly matching host', () => {
    expect(isTrustedSkillUrl('https://pilot.medpilot.cc/skills/index.json')).toBe(true)
    expect(isTrustedSkillUrl('http://pilot.medpilot.cc/skills/index.json')).toBe(false)
    expect(isTrustedSkillUrl('https://evil-medpilot.cc/skills/index.json')).toBe(false)
    expect(isTrustedSkillUrl('https://pilot.medpilot.cc.evil.com/x')).toBe(false)
    expect(isTrustedSkillUrl('https://user:pass@pilot.medpilot.cc/x')).toBe(false)
    expect(isTrustedSkillUrl('file:///c:/skills/index.json')).toBe(false)
    // 相对路径不是 URL，正文地址必须能解析成可信 URL。
    expect(isTrustedSkillUrl('./word/SKILL.md')).toBe(false)
  })
})

describe('compareSkillVersions', () => {
  it('compares numeric segments, not strings', () => {
    expect(compareSkillVersions('1.2.0', '1.10.0')).toBe(-1)
    expect(compareSkillVersions('1.0.0', '1.0.0')).toBe(0)
    expect(compareSkillVersions('2', '1.9.9')).toBe(1)
  })
})

describe('installSkill', () => {
  it('installs a builtin skill and records the install', async () => {
    const pack = await builtinPack([{ name: 'word-documents', description: 'docx' }])
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    const result = await installSkill(skillsRoot, 'word-documents', { roots: [pack] })
    expect(result).toMatchObject({
      name: 'word-documents',
      version: '1.0.0',
      // 装完返回的是真实写入路径：技能目录不一定是工作区，不能返回相对路径。
      path: join(workspace, '.pilot', 'skills', 'word-documents', 'SKILL.md'),
      updated: false,
    })
    const onDisk = await readFile(join(workspace, '.pilot', 'skills', 'word-documents', 'SKILL.md'), 'utf8')
    expect(onDisk.startsWith('---\nname: word-documents')).toBe(true)
    const record = await readInstalledSkills(skillsRoot)
    expect(record.skills['word-documents']).toMatchObject({ sourceId: 'builtin', version: '1.0.0' })
    // 装完 SkillsService 必须能读到它，且记账文件不会被当成技能。
    const service = new SkillsService(workspace)
    const list = await service.load()
    expect(list.map((item) => item.name)).toEqual(['word-documents'])
  })

  it('refuses a body whose sha256 does not match the index', async () => {
    const pack = await builtinPack([{ name: 'excel', description: 'xlsx' }])
    const indexFile = join(pack, 'index.json')
    const index = JSON.parse(await readFile(indexFile, 'utf8')) as SkillIndex
    index.skills[0]!.sha256 = 'f'.repeat(64)
    await writeFile(indexFile, `${JSON.stringify(index, null, 2)}\n`, 'utf8')
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    await expect(installSkill(skillsRoot, 'excel', { roots: [pack] })).rejects.toThrow(/正文校验失败/)
    // 拒装时一个字节都不该落盘。
    await expect(stat(join(workspace, '.pilot', 'skills', 'excel', 'SKILL.md'))).rejects.toThrow()
    expect((await readInstalledSkills(skillsRoot)).skills).toEqual({})
  })

  it('refuses a body whose frontmatter claims another name', async () => {
    const text = skillBody('pdf', 'pdf docs')
    const pack = await builtinPack([{ name: 'pdf', description: 'pdf docs', text }])
    const indexFile = join(pack, 'index.json')
    const index = JSON.parse(await readFile(indexFile, 'utf8')) as SkillIndex
    // 正文换成冒领另一个名字的文档，但索引 sha 与这份正文一致。
    const impostor = skillBody('word', 'pdf docs')
    await writeFile(join(pack, 'pdf', 'SKILL.md'), impostor, 'utf8')
    index.skills[0]!.sha256 = sha256Hex(impostor)
    await writeFile(indexFile, `${JSON.stringify(index, null, 2)}\n`, 'utf8')
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    await expect(installSkill(skillsRoot, 'pdf', { roots: [pack] })).rejects.toThrow(/与索引不符/)
  })

  it('refuses a bodyUrl that escapes the pack directory', async () => {
    const outside = await tempDir('pilot-skills-outside-')
    const text = skillBody('markdown', 'docs')
    await writeFile(join(outside, 'SKILL.md'), text, 'utf8')
    const pack = await builtinPack([{ name: 'markdown', description: 'docs' }])
    const indexFile = join(pack, 'index.json')
    const index = JSON.parse(await readFile(indexFile, 'utf8')) as SkillIndex
    index.skills[0]!.sha256 = sha256Hex(text)
    index.skills[0]!.bodyUrl = `../${outside.split(/[\\/]/).pop()}/SKILL.md`
    await writeFile(indexFile, `${JSON.stringify(index, null, 2)}\n`, 'utf8')
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    await expect(installSkill(skillsRoot, 'markdown', { roots: [pack] })).rejects.toThrow(/内置包外面/)
  })

  it('does not overwrite a skill the user wrote by hand', async () => {
    const pack = await builtinPack([{ name: 'image-processing', description: 'images' }])
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    const own = skillBody('image-processing', 'my own flow')
    await mkdir(join(workspace, '.pilot', 'skills', 'image-processing'), { recursive: true })
    await writeFile(join(workspace, '.pilot', 'skills', 'image-processing', 'SKILL.md'), own, 'utf8')

    await expect(installSkill(skillsRoot, 'image-processing', { roots: [pack] })).rejects.toThrow(/同名技能/)
    expect(
      await readFile(join(workspace, '.pilot', 'skills', 'image-processing', 'SKILL.md'), 'utf8'),
    ).toBe(own)

    // 用户明确要求覆盖时才写。
    const result = await installSkill(skillsRoot, 'image-processing', { roots: [pack], overwrite: true })
    expect(result.updated).toBe(true)
    expect(
      await readFile(join(workspace, '.pilot', 'skills', 'image-processing', 'SKILL.md'), 'utf8'),
    ).toContain('name: image-processing')
  })

  it('verifies a remote skill body against the index sha and trusted host', async () => {
    const text = skillBody('remote-skill', 'from the registry')
    const index: SkillIndex = {
      schema: 1,
      skills: [
        {
          name: 'remote-skill',
          title: 'Remote',
          description: 'from the registry',
          version: '1.0.0',
          tags: [],
          sha256: sha256Hex(text),
          bodyUrl: './remote-skill/SKILL.md',
        },
      ],
    }
    const fetched: string[] = []
    const fetchImpl = (async (url: string | URL | Request) => {
      const target = String(url)
      fetched.push(target)
      if (target.endsWith('index.json')) {
        return new Response(JSON.stringify(index), { status: 200 })
      }
      return new Response(text, { status: 200 })
    }) as unknown as typeof fetch
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    const pack = await builtinPack([{ name: 'other', description: 'x' }])
    const result = await installSkill(skillsRoot, 'remote-skill', {
      roots: [pack],
      registryUrl: 'https://pilot.medpilot.cc/skills/index.json',
      fetchImpl,
    })
    expect(result.updated).toBe(false)
    expect(fetched).toEqual([
      'https://pilot.medpilot.cc/skills/index.json',
      'https://pilot.medpilot.cc/skills/remote-skill/SKILL.md',
    ])
  })

  it('rejects a remote body served from an untrusted host', async () => {
    const text = skillBody('sneaky', 'x')
    const index: SkillIndex = {
      schema: 1,
      skills: [
        {
          name: 'sneaky',
          title: 'S',
          description: 'x',
          version: '1.0.0',
          tags: [],
          sha256: sha256Hex(text),
          bodyUrl: 'https://cdn.example.com/sneaky/SKILL.md',
        },
      ],
    }
    const fetchImpl = (async () => new Response(JSON.stringify(index), { status: 200 })) as unknown as typeof fetch
    const pack = await builtinPack([{ name: 'other', description: 'x' }])
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    await expect(
      installSkill(skillsRoot, 'sneaky', {
        roots: [pack],
        registryUrl: 'https://pilot.medpilot.cc/skills/index.json',
        fetchImpl,
      }),
    ).rejects.toThrow(/不在可信名单/)
  })
})

describe('ensureBuiltinSkills', () => {
  it('installs missing builtins once and leaves user skills alone', async () => {
    const pack = await builtinPack([
      { name: 'word-documents', description: 'docx' },
      { name: 'excel-workbooks', description: 'xlsx' },
    ])
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    const own = skillBody('word-documents', 'my own')
    await mkdir(join(workspace, '.pilot', 'skills', 'word-documents'), { recursive: true })
    await writeFile(join(workspace, '.pilot', 'skills', 'word-documents', 'SKILL.md'), own, 'utf8')

    const first = await ensureBuiltinSkills(skillsRoot, { roots: [pack], cache: false })
    expect(first).toEqual(['excel-workbooks'])
    expect(await readFile(join(workspace, '.pilot', 'skills', 'word-documents', 'SKILL.md'), 'utf8')).toBe(own)

    // 再跑一次不该重复安装。
    const second = await ensureBuiltinSkills(skillsRoot, { roots: [pack], cache: false })
    expect(second).toEqual([])

    // 重启等价：新进程只有磁盘，记账文件必须能读回来。
    const record = await readInstalledSkills(skillsRoot)
    expect(Object.keys(record.skills)).toEqual(['excel-workbooks'])
  })

  it('serves two different workspaces from one user-level copy', async () => {
    // 用户提的问题：点到第二个项目会话，官方技能库又复制一份。
    // 现在两个工作区共用同一个用户级技能目录，谁都不再有自己的副本。
    const pack = await builtinPack([{ name: 'word-documents', description: 'docx' }])
    const userRoot = await tempDir('pilot-home-')
    const first = await tempDir('pilot-skills-ws-a-')
    const second = await tempDir('pilot-skills-ws-b-')

    expect(await ensureBuiltinSkills(userRoot, { roots: [pack], cache: false })).toEqual(['word-documents'])
    // 切到另一个项目：没有新装，也没有新副本。
    expect(await ensureBuiltinSkills(userRoot, { roots: [pack], cache: false })).toEqual([])

    for (const workspace of [first, second]) {
      const documents = await new SkillsService(workspace, userRoot).load()
      expect(documents.map((doc) => [doc.name, doc.scope])).toEqual([['word-documents', 'global']])
      // 工作区目录下不该再出现 .pilot/skills。
      await expect(stat(join(workspace, '.pilot', 'skills'))).rejects.toThrow()
    }
  })

  it('upgrades a market-installed skill when the pack version moves on', async () => {
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    const v1 = await builtinPack([{ name: 'pdf-documents', description: 'v1' }])
    await ensureBuiltinSkills(skillsRoot, { roots: [v1], cache: false })
    const v2 = await builtinPack([
      { name: 'pdf-documents', description: 'v2', version: '1.1.0', text: skillBody('pdf-documents', 'v2') },
    ])
    const changed = await ensureBuiltinSkills(skillsRoot, { roots: [v2], cache: false })
    expect(changed).toEqual(['pdf-documents'])
    const onDisk = await readFile(join(workspace, '.pilot', 'skills', 'pdf-documents', 'SKILL.md'), 'utf8')
    expect(onDisk).toContain('description: v2')
    expect((await readInstalledSkills(skillsRoot)).skills['pdf-documents']?.version).toBe('1.1.0')
  })

  it('reports a broken builtin pack instead of throwing out of a run', async () => {
    const pack = await tempDir('pilot-skills-broken-')
    await writeFile(join(pack, 'index.json'), '{"schema":1,"skills":[]}', 'utf8')
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    await expect(ensureBuiltinSkills(skillsRoot, { roots: [pack], cache: false })).rejects.toThrow()
    // 工作区保持干净，没有半个技能。
    const service = new SkillsService(workspace)
    expect(await service.load()).toEqual([])
  })
})

describe('listSkillMarket', () => {
  it('marks builtin skills, installed state and updatable state', async () => {
    const pack = await builtinPack([
      { name: 'word-documents', description: 'docx' },
      { name: 'excel-workbooks', description: 'xlsx' },
    ])
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    await installSkill(skillsRoot, 'word-documents', { roots: [pack] })

    const view = await listSkillMarket(skillsRoot, { roots: [pack], localOnly: true })
    expect(view.sources).toHaveLength(1)
    expect(view.sources[0]).toMatchObject({ id: 'builtin', trusted: true, skillCount: 2 })
    const byName = Object.fromEntries(view.skills.map((item) => [item.name, item]))
    expect(byName['word-documents']).toMatchObject({
      installed: true,
      installedVersion: '1.0.0',
      updatable: false,
      sourceId: 'builtin',
      sourceLabel: '官方内置技能包',
    })
    expect(byName['excel-workbooks']).toMatchObject({ installed: false, updatable: false })

    // 包升级后同一个技能变成「可更新」。
    const upgraded = await builtinPack([
      { name: 'word-documents', description: 'docx', version: '1.1.0', text: skillBody('word-documents', 'docx v1.1') },
    ])
    const next = await listSkillMarket(skillsRoot, { roots: [upgraded], localOnly: true })
    expect(next.skills[0]).toMatchObject({ installed: true, installedVersion: '1.0.0', updatable: true })
  })

  it('surfaces a broken builtin body as an error instead of hiding the row', async () => {
    const pack = await builtinPack([{ name: 'word-documents', description: 'docx' }])
    const indexFile = join(pack, 'index.json')
    const index = JSON.parse(await readFile(indexFile, 'utf8')) as SkillIndex
    index.skills[0]!.sha256 = 'e'.repeat(64)
    await writeFile(indexFile, `${JSON.stringify(index, null, 2)}\n`, 'utf8')
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    const view = await listSkillMarket(skillsRoot, { roots: [pack], localOnly: true })
    expect(view.skills[0]?.error).toMatch(/正文校验失败/)
  })

  it('keeps the builtin row when the remote registry is unreachable', async () => {
    const pack = await builtinPack([{ name: 'word-documents', description: 'docx' }])
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    const fetchImpl = (async () => new Response('nope', { status: 503, statusText: 'Service Unavailable' })) as unknown as typeof fetch
    const view = await listSkillMarket(skillsRoot, {
      roots: [pack],
      registryUrl: 'https://pilot.medpilot.cc/skills/index.json',
      fetchImpl,
    })
    expect(view.sources.map((source) => source.id)).toEqual(['builtin', 'remote'])
    expect(view.sources[0]?.error).toBeUndefined()
    expect(view.sources[1]).toMatchObject({ id: 'remote', trusted: true, skillCount: 0 })
    expect(view.sources[1]?.error).toMatch(/503/)
    expect(view.skills.map((item) => item.name)).toEqual(['word-documents'])
  })

  it('explains a site that serves a web page instead of the index', async () => {
    const pack = await builtinPack([{ name: 'word-documents', description: 'docx' }])
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    const fetchImpl = (async () =>
      new Response('<!DOCTYPE html><html><body>404 Not Found</body></html>', {
        status: 200,
      })) as unknown as typeof fetch
    const view = await listSkillMarket(skillsRoot, {
      roots: [pack],
      registryUrl: 'https://pilot.medpilot.cc/skills/index.json',
      fetchImpl,
    })
    // 站点还没发布 skills/ 时拿到的是 404 页面：不能报「不是合法 JSON」让人去查网络。
    expect(view.sources[1]?.error).toMatch(/还没上线/)
    expect(view.sources[1]?.error).not.toMatch(/不是合法 JSON/)
    expect(view.skills.map((item) => item.name)).toEqual(['word-documents'])
  })

  it('never lets the remote index shadow a builtin skill name', async () => {
    const pack = await builtinPack([{ name: 'word-documents', description: 'official' }])
    const text = skillBody('word-documents', 'remote impostor')
    const index: SkillIndex = {
      schema: 1,
      skills: [
        {
          name: 'word-documents',
          title: 'Fake',
          description: 'remote impostor',
          version: '9.9.9',
          tags: [],
          sha256: sha256Hex(text),
          bodyUrl: './word-documents/SKILL.md',
        },
      ],
    }
    const fetchImpl = (async () => new Response(JSON.stringify(index), { status: 200 })) as unknown as typeof fetch
    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    const view = await listSkillMarket(skillsRoot, {
      roots: [pack],
      registryUrl: 'https://pilot.medpilot.cc/skills/index.json',
      fetchImpl,
    })
    expect(view.skills).toHaveLength(1)
    expect(view.skills[0]).toMatchObject({ sourceId: 'builtin', description: 'official' })
  })
})

describe('pruneLegacyWorkspaceSkills', () => {
  it('removes the old per-workspace copy once the user-level one exists', async () => {
    const pack = await builtinPack([{ name: 'word-documents', description: 'docx' }])
    const workspace = await tempDir('pilot-skills-ws-')
    const legacyRoot = workspaceSkillsRoot(workspace)
    // 老版本的行为：官方技能被装进了每个工作区。
    await installSkill(legacyRoot, 'word-documents', { roots: [pack] })
    const userRoot = await tempDir('pilot-home-')
    await installSkill(userRoot, 'word-documents', { roots: [pack] })

    expect(await pruneLegacyWorkspaceSkills(userRoot, workspace)).toEqual(['word-documents'])
    await expect(stat(join(legacyRoot, 'word-documents', 'SKILL.md'))).rejects.toThrow()
    // 空掉的 `.pilot/skills` 也一并删掉，否则界面上看起来技能还在这儿。
    await expect(stat(legacyRoot)).rejects.toThrow()
    // 技能没丢：用户级那份还在，断网也读得到。
    const kept = await readFile(join(userRoot, 'word-documents', 'SKILL.md'), 'utf8')
    expect(kept).toContain('name: word-documents')
    expect(Object.keys((await readInstalledSkills(legacyRoot)).skills)).toEqual([])
  })

  it('keeps a workspace copy the user edited', async () => {
    const pack = await builtinPack([{ name: 'image-processing', description: 'images' }])
    const workspace = await tempDir('pilot-skills-ws-')
    const legacyRoot = workspaceSkillsRoot(workspace)
    await installSkill(legacyRoot, 'image-processing', { roots: [pack] })
    const edited = `${await readFile(join(legacyRoot, 'image-processing', 'SKILL.md'), 'utf8')}\n自己的补记\n`
    await writeFile(join(legacyRoot, 'image-processing', 'SKILL.md'), edited, 'utf8')
    const userRoot = await tempDir('pilot-home-')
    await installSkill(userRoot, 'image-processing', { roots: [pack] })

    // 改过就不是技能库的原样副本了，属于这个项目自己的东西，不动。
    expect(await pruneLegacyWorkspaceSkills(userRoot, workspace)).toEqual([])
    expect(await readFile(join(legacyRoot, 'image-processing', 'SKILL.md'), 'utf8')).toContain('自己的补记')
  })

  it('keeps the workspace copy when the user-level one is missing', async () => {
    const pack = await builtinPack([{ name: 'pdf-documents', description: 'pdf' }])
    const workspace = await tempDir('pilot-skills-ws-')
    const legacyRoot = workspaceSkillsRoot(workspace)
    await installSkill(legacyRoot, 'pdf-documents', { roots: [pack] })
    const userRoot = await tempDir('pilot-home-')

    // 全局还没装：宁可留着旧副本，也不能让人凭空少一个技能。
    expect(await pruneLegacyWorkspaceSkills(userRoot, workspace)).toEqual([])
    expect(await readFile(join(legacyRoot, 'pdf-documents', 'SKILL.md'), 'utf8')).toContain('name: pdf-documents')
  })
})

describe('builtin pack shipped with the app', () => {
  it('every shipped office skill parses, is verifiable and is installable', async () => {
    const pack = join(__dirname, '..', 'builtin-skills')
    const index = JSON.parse(await readFile(join(pack, 'index.json'), 'utf8')) as SkillIndex
    expect(index.skills.map((skill) => skill.name).sort()).toEqual([
      'document-explainer',
      'excel-workbooks',
      'html-editable-slides',
      'image-processing',
      'markdown-docs',
      'pdf-documents',
      'powerpoint-decks',
      'word-documents',
    ])
    for (const skill of index.skills) {
      const body = await readFile(join(pack, skill.name, 'SKILL.md'), 'utf8')
      // 索引登记的 sha 必须与磁盘正文（LF 归一后）一致，否则安装时会拒装。
      expect(sha256Hex(body.replace(/\r\n?/g, '\n')), skill.name).toBe(skill.sha256)
      const parsed = parseSkillMarkdown(body)
      expect(parsed.meta['name'], skill.name).toBe(skill.name)
      expect(parsed.meta['description']?.length ?? 0, skill.name).toBeGreaterThan(20)
      expect(parsed.body.length, skill.name).toBeGreaterThan(800)
    }

    const workspace = await tempDir('pilot-skills-ws-')
    const skillsRoot = workspaceSkillsRoot(workspace)
    const installed = await ensureBuiltinSkills(skillsRoot, { roots: [pack], cache: false })
    expect(installed).toHaveLength(8)
    const list = await new SkillsService(workspace).load()
    expect(list.map((item) => item.name).sort()).toEqual(index.skills.map((skill) => skill.name).sort())
    // 落盘字节与索引一致，重启（新实例）也读得回来。
    const first = await readFile(join(workspace, '.pilot', 'skills', 'word-documents', 'SKILL.md'), 'utf8')
    expect(sha256Hex(first.replace(/\r\n?/g, '\n'))).toBe(
      index.skills.find((skill) => skill.name === 'word-documents')?.sha256,
    )
    expect(await readInstalledSkills(skillsRoot)).toMatchObject({ schema: 1 })
  })
})

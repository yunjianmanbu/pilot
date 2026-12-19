import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SkillBodyDialog,
  SkillCard,
  SkillMarketCard,
  SkillMarketSources,
  createSkillPrompt,
  marketAction,
  skillPrompt,
} from '../src/renderer/src/components/SkillsPanel'
import { SkillsService } from '../src/main/agent/skills'
import { createBridge } from '../src/shared/bridge'
import { setLocale } from '../src/renderer/src/i18n'
import { hidesSessionTopbar } from '../src/renderer/src/ui'
import type { SkillListItem, SkillMarketItem } from '../src/shared/types'

// 断言钉住中文原文；CI 运行在 en-US 的 Linux 上，先固定生效语言。
setLocale('zh-CN')

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

const skill: SkillListItem = {
  name: 'release',
  description: '发版：出包、校验、上传、回读',
  whenToUse: '用户说「发版」或要同步下载主机时',
  path: '.pilot/skills/release/SKILL.md',
  bodyChars: 1234,
  resources: ['checklist.md'],
}

/**
 * 技能本来只存在于系统提示里：模型看得到清单，用户看不到，也没有办法指定
 * 「这次用这条」。这组用例钉住补上的入口——卡片上必须出现名称、什么时候用、
 * 正文长度与路径，「用这条」必须真的把技能名带进输入框。
 */
describe('skills panel entry', () => {
  it('renders a skill card with the facts a user needs to pick it', () => {
    const html = renderToStaticMarkup(<SkillCard skill={skill} />)
    expect(html).toContain('release')
    expect(html).toContain('发版：出包、校验、上传、回读')
    expect(html).toContain('什么时候用')
    expect(html).toContain('用户说「发版」或要同步下载主机时')
    expect(html).toContain('1234')
    expect(html).toContain('1 个附属文件')
    expect(html).toContain('.pilot/skills/release/SKILL.md')
    expect(html).toContain('看全文')
    expect(html).toContain('用这条')
  })

  it('shows the body in a modal preview, not expanded under the card', () => {
    const closed = renderToStaticMarkup(<SkillCard skill={skill} />)
    expect(closed).not.toContain('步骤一')
    // 卡片里不再有正文容器：正文只在弹框里出。
    expect(closed).not.toContain('skills-body')
    const dialog = renderToStaticMarkup(
      <SkillBodyDialog
        skill={skill}
        detail={{ ...skill, body: '步骤一：跑测试' }}
        onClose={() => undefined}
      />,
    )
    expect(dialog).toContain('role="dialog"')
    expect(dialog).toContain('aria-modal="true"')
    expect(dialog).toContain('skills-body')
    expect(dialog).toContain('步骤一：跑测试')
  })

  it('shows a reading state and an unreadable hint inside the dialog', () => {
    const loading = renderToStaticMarkup(
      <SkillBodyDialog skill={skill} loading onClose={() => undefined} />,
    )
    expect(loading).toContain('正在读取全文…')
    const missing = renderToStaticMarkup(
      <SkillBodyDialog skill={skill} detail={null} onClose={() => undefined} />,
    )
    expect(missing).toContain('读不到这条技能的正文')
  })

  it('turns "use this one" into a prompt that names the skill and the tool', () => {
    const prompt = skillPrompt('release')
    expect(prompt).toContain('release')
    expect(prompt).toContain('use_skill')
    // 技能是文档：提示词里必须写明先不要动文件，避免点一下就开写。
    expect(prompt).toContain('先不要动文件')
  })

  it('turns "new skill" into a create_skill prompt with the real path', () => {
    const prompt = createSkillPrompt()
    expect(prompt).toContain('create_skill')
    expect(prompt).toContain('.pilot/skills/')
    expect(prompt).toContain('SKILL.md')
  })

  it('keeps the skills page on the same topbar rule as every other panel', () => {
    expect(hidesSessionTopbar('skills')).toBe(true)
    expect(hidesSessionTopbar('chat')).toBe(false)
  })

  it('routes the bridge calls to the IPC channels the main process registers', async () => {
    const calls: Array<{ channel: string; args: unknown[] }> = []
    const bridge = createBridge({
      invoke: async (channel: string, ...args: unknown[]) => {
        calls.push({ channel, args })
        return null
      },
      on: () => () => undefined,
    })
    await bridge.skillsList('E:/work')
    await bridge.readSkill('E:/work', 'release')
    // 导入导出也必须走真正注册过的通道：通道名写错时界面只会静悄悄什么都不发生。
    await bridge.importSkills('E:/work', { overwrite: true, paths: ['E:/tmp/a.md'] })
    // 「导入到全局」与插件、应用一致：同一个通道带上 scope，主进程装到用户目录。
    await bridge.importSkills('E:/work', { overwrite: false, scope: 'global' })
    await bridge.exportSkills('E:/work')
    expect(calls).toEqual([
      { channel: 'pilot:skills-list', args: ['E:/work'] },
      { channel: 'pilot:skills-read', args: ['E:/work', 'release'] },
      {
        channel: 'pilot:skills-import',
        args: ['E:/work', { overwrite: true, paths: ['E:/tmp/a.md'] }],
      },
      {
        channel: 'pilot:skills-import',
        args: ['E:/work', { overwrite: false, scope: 'global' }],
      },
      { channel: 'pilot:skills-export', args: ['E:/work', undefined] },
    ])
  })

  it('reads a real SKILL.md through the same service the IPC uses', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-skills-panel-'))
    cleanups.push(root)
    await mkdir(join(root, '.pilot', 'skills', 'release'), { recursive: true })
    await writeFile(
      join(root, '.pilot', 'skills', 'release', 'SKILL.md'),
      [
        '---',
        'name: release',
        'description: 发版流程',
        'when_to_use: 用户说要发版',
        '---',
        '',
        '跑测试，再出包。',
      ].join('\n'),
      'utf8',
    )
    const service = new SkillsService(root)
    const list = await service.load()
    expect(list.map((entry) => entry.name)).toEqual(['release'])
    const doc = service.read('release')
    // dir 是面板拼 `.pilot/skills/<dir>/SKILL.md` 的依据，丢了路径就错了。
    expect(doc?.dir).toBe('release')
    expect(doc?.body).toContain('跑测试，再出包。')
    expect(doc?.body.length).toBeGreaterThan(0)
  })
})

const marketItem: SkillMarketItem = {
  name: 'word-documents',
  title: 'Word 文档（.docx）',
  description: '用 python-docx 生成与修改 .docx。',
  whenToUse: '用户要交一份 Word 文稿时',
  version: '1.0.0',
  tags: ['office', 'word'],
  sourceId: 'builtin',
  sourceLabel: '官方内置技能包',
  sha256: 'a'.repeat(64),
  installed: false,
  updatable: false,
}

/**
 * 技能库是「从可信来源拉一份到本地」，所以卡片必须说清来源、版本、装没装，
 * 按钮说什么取决于已装状态；来源连不上时要把原因写给用户，而不是静默变空列表。
 */
describe('skills library', () => {
  it('decides the button from the installed state, never from the folder name', () => {
    expect(marketAction(marketItem)).toBe('install')
    expect(marketAction({ ...marketItem, installed: true, installedVersion: '1.0.0' })).toBe('installed')
    expect(
      marketAction({ ...marketItem, installed: true, installedVersion: '1.0.0', updatable: true }),
    ).toBe('update')
    // 同名但没记账 = 用户自己写的，覆盖前要再问一次。
    expect(marketAction({ ...marketItem, installed: true })).toBe('overwrite')
    expect(marketAction({ ...marketItem, error: '正文 sha256 与索引不符' })).toBe('blocked')
  })

  it('renders source, version, tags and the target path', () => {
    const html = renderToStaticMarkup(<SkillMarketCard item={marketItem} />)
    expect(html).toContain('Word 文档（.docx）')
    expect(html).toContain('官方内置技能包')
    expect(html).toContain('v1.0.0')
    expect(html).toContain('office')
    expect(html).toContain('用户要交一份 Word 文稿时')
    expect(html).toContain('.pilot/skills/word-documents/SKILL.md')
    expect(html).toContain('安装到工作区')
    // 索引里的 sha 只露前 12 位，够用户回查又不会把卡片挤爆。
    expect(html).toContain('sha256 aaaaaaaaaaaa…')
  })

  it('says update, overwrite and installed explicitly', () => {
    const update = renderToStaticMarkup(
      <SkillMarketCard item={{ ...marketItem, installed: true, installedVersion: '0.9.0', updatable: true }} />,
    )
    expect(update).toContain('更新到 1.0.0')
    expect(update).toContain('已装 0.9.0，可更新')

    const overwrite = renderToStaticMarkup(<SkillMarketCard item={{ ...marketItem, installed: true }} />)
    expect(overwrite).toContain('覆盖安装')
    expect(overwrite).toContain('工作区已有同名技能')

    const installed = renderToStaticMarkup(
      <SkillMarketCard item={{ ...marketItem, installed: true, installedVersion: '1.0.0' }} />,
    )
    expect(installed).toContain('已安装 1.0.0')
    // 已安装/校验失败的按钮不能再点，否则会白白覆盖一次。
    expect(installed).toContain('disabled')
  })

  it('shows a verification error on the card instead of hiding the row', () => {
    const html = renderToStaticMarkup(
      <SkillMarketCard item={{ ...marketItem, error: '正文校验失败：sha256 与索引不符' }} />,
    )
    expect(html).toContain('正文校验失败')
    expect(html).toContain('disabled')
  })

  it('prints each source with trust state, count and why it failed', () => {
    const html = renderToStaticMarkup(
      <SkillMarketSources
        sources={[
          { id: 'builtin', label: '官方内置技能包', url: 'app://builtin-skills', trusted: true, skillCount: 6 },
          {
            id: 'remote',
            label: '在线技能库',
            url: 'https://pilot.medpilot.cc/skills/index.json',
            trusted: true,
            skillCount: 0,
            error: '索引下载失败：503 Service Unavailable',
          },
          { id: 'bad', label: '某镜像', url: 'https://cdn.example.com/skills/index.json', trusted: false, skillCount: 0 },
        ]}
      />,
    )
    expect(html).toContain('官方内置技能包')
    expect(html).toContain('可信来源')
    expect(html).toContain('6 条')
    expect(html).toContain('https://pilot.medpilot.cc/skills/index.json')
    expect(html).toContain('索引下载失败')
    expect(html).toContain('不在可信名单')
  })

  it('routes the library bridge calls to the market channels', async () => {
    const calls: Array<{ channel: string; args: unknown[] }> = []
    const bridge = createBridge({
      invoke: async (channel: string, ...args: unknown[]) => {
        calls.push({ channel, args })
        return null
      },
      on: () => () => undefined,
    })
    await bridge.skillsMarket('E:/work')
    await bridge.installSkill('E:/work', 'word-documents', true)
    expect(calls).toEqual([
      { channel: 'pilot:skills-market', args: ['E:/work'] },
      { channel: 'pilot:skills-install', args: ['E:/work', 'word-documents', true] },
    ])
  })
})

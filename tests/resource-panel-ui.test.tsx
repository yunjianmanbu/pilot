/**
 * 三类资源面板上「勾选导出 / 面板内新建与编辑 / 交给对话」这三个入口的渲染。
 *
 * 这些按钮本身没有业务逻辑，但它们是用户唯一能看到的入口：勾选框没画出来，
 * 用户就以为只能整包导出；编辑表单少一个必填提示，点了「创建技能」没反应。
 * 所以这里静态渲染真实组件，断言用户眼里的字与禁用态。
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AppLogo } from '../src/renderer/src/components/AppsPanel'
import { PairLoadMore } from '../src/renderer/src/components/KnowledgePanel'
import { KnowledgeListNote } from '../src/renderer/src/components/SessionResourcesPanel'
import { SkillCard, SkillEditor } from '../src/renderer/src/components/SkillsPanel'
import { setLocale } from '../src/renderer/src/i18n'
import type { PluginRecordView, SkillListItem } from '../src/shared/types'

setLocale('zh')

const skill: SkillListItem = {
  name: 'weekly-report',
  description: '把本周提交整理成周报',
  whenToUse: '用户提到周报时',
  scope: 'workspace',
  path: '.pilot/skills/weekly-report/SKILL.md',
  bodyChars: 120,
  resources: [],
}

describe('技能卡片：勾选导出与编辑入口', () => {
  it('传了 onSelect 才画勾选框，勾上的卡片带 is-selected', () => {
    const plain = renderToStaticMarkup(<SkillCard skill={skill} />)
    expect(plain).not.toContain('type="checkbox"')
    expect(plain).not.toContain('is-selected')
    // 单独渲染时不带「编辑」按钮，保持原有卡片形状。
    expect(plain).not.toContain('>编辑<')

    const selectable = renderToStaticMarkup(
      <SkillCard skill={skill} selectable selected onSelect={() => undefined} onEdit={() => undefined} />,
    )
    expect(selectable).toContain('type="checkbox"')
    expect(selectable).toContain('checked=""')
    expect(selectable).toContain('skills-card is-selected')
    expect(selectable).toContain('勾选「weekly-report」用于导出')
    expect(selectable).toContain('>编辑<')
  })
})

describe('技能编辑表单', () => {
  it('新建：空表单时「创建技能」不可点，可以改回交给对话写', () => {
    const html = renderToStaticMarkup(
      <SkillEditor
        initial={{
          mode: 'create',
          name: '',
          description: '',
          whenToUse: '',
          body: '',
          scope: 'workspace',
        }}
        onCancel={() => undefined}
        onAskAi={() => undefined}
        onSave={() => undefined}
      />,
    )
    expect(html).toContain('手写一条技能')
    expect(html).toContain('直接写成 SKILL.md，不经对话')
    expect(html).toContain('创建技能')
    expect(html).toContain('改为交给对话写')
    expect(html).toContain('名字（目录名）')
    // 名字、描述、正文都空 → 保存按钮禁用。
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>创建技能<\/button>/)
  })

  it('编辑：名字锁住、没有「交给对话写」、按钮变「保存修改」', () => {
    const html = renderToStaticMarkup(
      <SkillEditor
        initial={{
          mode: 'edit',
          name: 'weekly-report',
          description: '把本周提交整理成周报',
          whenToUse: '',
          body: '1. 找出本周提交',
          scope: 'workspace',
        }}
        onCancel={() => undefined}
        onAskAi={() => undefined}
        onSave={() => undefined}
      />,
    )
    expect(html).toContain('编辑技能「weekly-report」')
    expect(html).toContain('保存修改')
    expect(html).not.toContain('改为交给对话写')
    // 编辑时名字只读，否则改一个字就成了另一条技能。
    expect(html).toMatch(/<input[^>]*readOnly=""[^>]*value="weekly-report"/)
    // 必填都填了，保存按钮可点。
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>保存修改<\/button>/)
  })
})

describe('记录列表的截断提示', () => {
  it('「记录」抽屉：早期轮次未加载时写明还有多少轮，并给出再加载按钮', () => {
    const html = renderToStaticMarkup(
      <KnowledgeListNote loaded={60} total={216} loadingMore={false} onLoadEarlier={() => undefined} />,
    )
    expect(html).toContain('已显示最近 60 轮，还有更早的 156 轮未加载')
    expect(html).toContain('再加载 60 轮')
    expect(html).not.toContain('disabled=""')
  })

  it('全部加载完就不再画提示行', () => {
    const html = renderToStaticMarkup(
      <KnowledgeListNote loaded={216} total={216} loadingMore={false} onLoadEarlier={() => undefined} />,
    )
    expect(html).toBe('')
  })

  it('到主进程上限时说明原因而不是无限再加载', () => {
    const html = renderToStaticMarkup(
      <KnowledgeListNote loaded={500} total={800} loadingMore={false} onLoadEarlier={() => undefined} />,
    )
    expect(html).toContain('已到单次上限 500 轮')
    expect(html).not.toContain('再加载')
  })

  it('会话知识库面板的「再加载」与抽屉用同一套文案与限制', () => {
    const html = renderToStaticMarkup(
      <PairLoadMore loaded={80} total={216} loading={false} onLoad={() => undefined} />,
    )
    expect(html).toContain('还有更早的 136 轮未加载')
    expect(html).toContain('再加载 60 轮')
  })
})

describe('应用卡片 logo', () => {
  const base = {
    id: 'ledger',
    name: '储值台账',
    app: { title: '储值台账', icon: '', iconData: '' },
    signature: null,
  } as unknown as PluginRecordView

  it('有图片画图片，有 emoji 画字，都没有画名字首字', () => {
    const withImage = renderToStaticMarkup(
      <AppLogo
        app={
          {
            ...base,
            app: { title: '储值台账', icon: '', iconData: 'data:image/png;base64,AAAA' },
          } as PluginRecordView
        }
      />,
    )
    expect(withImage).toContain('<img')
    expect(withImage).toContain('data:image/png;base64,AAAA')

    const withEmoji = renderToStaticMarkup(
      <AppLogo
        app={
          { ...base, app: { title: '储值台账', icon: '💳', iconData: '' } } as PluginRecordView
        }
      />,
    )
    expect(withEmoji).toContain('💳')
    expect(withEmoji).not.toContain('<img')

    const fallback = renderToStaticMarkup(<AppLogo app={base} />)
    expect(fallback).toContain('储')
  })
})

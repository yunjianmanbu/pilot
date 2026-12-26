/**
 * 批次 7：左下角入口页 C（插件 / 应用 / 模型 / 反馈）。
 *
 * 与批次 5/6 同一套断言思路：静态渲染真实组件（不挂载浏览器 API，useEffect 不执行），
 * 断言统一骨架（unified-page / unified-toolbar / unified-empty / unified-loading /
 * unified-error / unified-notice）确实落到了用户看得见的地方；再做源码级断言，
 * 守住「旧的自造错误/提示条不得回潮」与「17 号样式覆盖了批次 7 的间距规则」。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AppsPanel } from '../src/renderer/src/components/AppsPanel'
import { FeedbackDialog } from '../src/renderer/src/components/FeedbackDialog'
import { ModelPanel } from '../src/renderer/src/components/ModelPanel'
import { PluginsPanel } from '../src/renderer/src/components/PluginsPanel'
import { setLocale } from '../src/renderer/src/i18n'
import type { ModelResource, SettingsView } from '../src/shared/types'

setLocale('zh')

const here = __dirname
const root = path.join(here, '..')
const read = (...parts: string[]) => readFileSync(path.join(root, ...parts), 'utf8')

const sources = {
  plugins: read('src', 'renderer', 'src', 'components', 'PluginsPanel.tsx'),
  apps: read('src', 'renderer', 'src', 'components', 'AppsPanel.tsx'),
  models: read('src', 'renderer', 'src', 'components', 'ModelPanel.tsx'),
  feedback: read('src', 'renderer', 'src', 'components', 'FeedbackDialog.tsx'),
}
const unifiedCss = read('src', 'renderer', 'src', 'styles', '17-unified-pages.css')
const spec = read('..', 'docs', 'ui-unification-spec.md')

/** 去掉注释与行注释，只留真正的代码行，避免注释里的类名被误算。 */
function codeOf(source: string): string {
  return source
    .split('\n')
    .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
    .join('\n')
}

function resource(id: string, patch: Partial<ModelResource> = {}): ModelResource {
  return {
    id,
    label: id,
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-test',
    tag: '',
    enabled: true,
    hasKey: true,
    keyHint: 'sk-…abcd',
    ...patch,
  }
}

const settings = {
  baseUrl: 'https://api.example.com/v1',
  model: 'gpt-test',
  modelResources: [resource('r1')],
  sessionModelId: 'r1',
  reviewModelId: '',
  observerModelId: '',
  evaluationModelIds: ['r1'],
} as unknown as SettingsView

describe('左下角入口页 C：统一骨架', () => {
  it('插件 / 应用 / 模型三个页面根节点都带 unified-page', () => {
    expect(sources.plugins).toMatch(/className="[^"]*\bunified-page\b[^"]*"/)
    expect(sources.apps).toMatch(/className="[^"]*\bunified-page\b[^"]*"/)
    expect(sources.models).toMatch(/className="[^"]*\bunified-page\b[^"]*"/)
  })

  it('插件页：没有工作区时给出统一空态', () => {
    const html = renderToStaticMarkup(<PluginsPanel workspace={null} />)
    expect(html).toContain('unified-page')
    expect(html).toContain('unified-empty')
    expect(html).toContain('还没有选择工作区')
  })

  it('插件页：工具栏、加载、空态、错误与提示都走公共类', () => {
    const code = codeOf(sources.plugins)
    expect(code).toContain('unified-toolbar plugins-toolbar')
    expect(code).toContain('unified-loading session-loading-view')
    expect(code).toContain('unified-empty empty-panel')
    expect(code).toContain('unified-error plugins-alert')
    expect(code).toContain('unified-notice is-ok')
    // 旧的 tools-error / tools-note plugins-notice 不得回潮
    expect(code).not.toContain('tools-error')
    expect(code).not.toContain('tools-note plugins-notice')
  })

  it('应用页：静态渲染出统一骨架与空态', () => {
    const html = renderToStaticMarkup(<AppsPanel workspace={null} />)
    expect(html).toContain('unified-page')
    expect(html).toContain('unified-toolbar plugins-toolbar')
    expect(html).toContain('unified-empty')
    expect(html).toContain('还没有安装应用')
  })

  it('应用页：不再用旧的自造错误/提示条', () => {
    const code = codeOf(sources.apps)
    expect(code).toContain('unified-error plugins-alert')
    expect(code).toContain('unified-notice is-ok')
    expect(code).toContain('unified-loading session-loading-view')
    expect(code).not.toContain('tools-error')
    expect(code).not.toContain('tools-note plugins-notice')
  })

  it('模型页：根节点带 unified-page，两块设置分节与卡片删除按钮', () => {
    const html = renderToStaticMarkup(
      <ModelPanel settings={settings} onSaved={() => {}} onNotice={() => {}} onError={() => {}} />,
    )
    expect(html).toContain('page panel-page model-page unified-page')
    expect((html.match(/class="settings-section"/g) ?? []).length).toBeGreaterThanOrEqual(2)
    // 卡片默认折叠（2026-12 统一风格改造），删除与保存按钮都在展开后的卡身里，
    // 静态渲染拿不到展开态，因此改从源码断言：破坏性「删除」与主操作「保存这张卡片」仍分开。
    const code = codeOf(sources.models)
    expect(code).toMatch(/className="button ghost small danger"[\s\S]{0,200}?t\("删除"\)/)
    expect(code).toContain('保存这张卡片')
  })

  it('模型页：错误行用公共 unified-error，不再用 settings-error', () => {
    const code = codeOf(sources.models)
    expect(code).toContain('unified-error')
    expect(code).not.toContain('settings-error')
  })

  it('反馈弹窗：保持在弹窗内，类型选中态与表单结构不变', () => {
    const html = renderToStaticMarkup(
      <FeedbackDialog version="1.0.0" onClose={() => {}} onError={() => {}} />,
    )
    expect(html).toContain('modal-body feedback-body')
    expect(html).toContain('feedback-kinds')
    expect(html).toContain('提交反馈')
    expect(html).toContain('取消')
  })

  it('反馈弹窗：错误行用公共 unified-error，不再用 settings-error', () => {
    const code = codeOf(sources.feedback)
    expect(code).toContain('unified-error')
    expect(code).not.toContain('settings-error')
  })

  it('17 号样式覆盖批次 7 的间距规则', () => {
    expect(unifiedCss).toContain('.page.unified-page > .plugins-tabs')
    expect(unifiedCss).toContain('.plugins-page.unified-page .unified-toolbar.plugins-toolbar')
    expect(unifiedCss).toContain('.model-page.unified-page > .settings-section')
    expect(unifiedCss).toContain('.model-page.unified-page .settings-section > *')
  })

  it('规范审计表：28 个入口全部收尾，没有遗留的「待处理」', () => {
    expect(spec).not.toContain('| 待处理 |')
    expect(spec).toContain('批次 7 落地的公共规则')
  })
})

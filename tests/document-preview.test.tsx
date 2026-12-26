import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  dirOf,
  encodeMediaPath,
  decodeMediaPath,
  joinMediaPath,
  legacyOfficeFamilyOf,
  mediaDirUrlFor,
  mediaFileUrlFor,
  mediaPathFromUrl,
  mediaUrlFor,
  parseMediaUrl,
  previewKindOf,
  resolveMediaRef,
  stepZoom,
  zoomLabel,
  zoomShortcut,
  ZOOM_MAX,
  ZOOM_MIN,
} from '../src/shared/media'
import { FilePreviewBody } from '../src/renderer/src/components/FilePreviewBody'
import { Markdown } from '../src/renderer/src/components/Markdown'
import {
  ConversionReportPanel,
  DocumentPreview,
  renderEngineLabel,
  renderFallbackCopy,
  unavailableCopy,
} from '../src/renderer/src/components/DocumentPreview'
import type { DocumentRender, FilePreview } from '../src/shared/types'
import { setLocale } from '../src/renderer/src/i18n'

// The fallback copy below is asserted in Chinese; the CI runner defaults to en-US,
// so pin the effective locale before rendering instead of asserting whatever the host uses.
setLocale('zh-CN')

function preview(partial: Partial<FilePreview>): FilePreview {
  return {
    path: 'demo/a.txt',
    size: 10,
    content: '',
    language: 'plaintext',
    truncated: false,
    kind: 'text',
    ...partial,
  }
}

describe('preview kinds', () => {
  it('treats markdown as text with its own renderer', () => {
    expect(previewKindOf('README.md')).toBe('markdown')
    expect(previewKindOf('docs/guide.markdown')).toBe('markdown')
    expect(previewKindOf('notes.MD')).toBe('markdown')
    expect(previewKindOf('a.ts')).toBe('text')
  })

  it('keeps html and media classification', () => {
    expect(previewKindOf('report.html')).toBe('html')
    expect(previewKindOf('shot.png')).toBe('image')
    expect(previewKindOf('clip.mp4')).toBe('video')
    expect(previewKindOf('track.mp3')).toBe('audio')
  })

  it('knows the folder of a file', () => {
    expect(dirOf('docs/guide.md')).toBe('docs')
    expect(dirOf('docs/deep/guide.md')).toBe('docs/deep')
    expect(dirOf('guide.md')).toBe('')
  })
})

describe('media urls', () => {
  it('round-trips the workspace-relative path', () => {
    for (const path of ['a.md', 'docs/中文 名称/index.html', 'x/y/z.png']) {
      expect(decodeMediaPath(encodeMediaPath(path))).toBe(path)
      expect(mediaPathFromUrl(mediaUrlFor(path))).toBe(path)
    }
  })

  it('serves a file from inside its own folder so relative assets resolve', () => {
    const url = mediaFileUrlFor('site/index.html')
    expect(url.startsWith(mediaDirUrlFor('site'))).toBe(true)
    expect(mediaPathFromUrl(url)).toBe('site/index.html')
    expect(parseMediaUrl(url)).toEqual({ base: 'site', tail: 'index.html' })
  })

  it('maps a nested asset of a served page back to a workspace path', () => {
    const target = parseMediaUrl(`${mediaDirUrlFor('site')}img/logo%20v2.png`)
    expect(target).toEqual({ base: 'site', tail: 'img/logo v2.png' })
    expect(mediaPathFromUrl(`${mediaDirUrlFor('site')}img/logo%20v2.png`)).toBe(
      'site/img/logo v2.png',
    )
  })

  it('refuses a path that climbs out of its folder', () => {
    expect(joinMediaPath('site', '../secret.txt')).toBeNull()
    expect(mediaPathFromUrl(`${mediaDirUrlFor('site')}../secret.txt`)).toBeNull()
  })

  it('refuses hosts that are not the local one', () => {
    expect(mediaPathFromUrl('https://example.com/a.md')).toBeNull()
    expect(mediaPathFromUrl('pilot-media://evil/abc')).toBeNull()
  })

  it('rewrites only references inside the folder', () => {
    const base = mediaDirUrlFor('docs')
    const folder = parseMediaUrl(base)?.base ?? ''
    expect(folder).toBe('docs')
    expect(resolveMediaRef(folder, 'img/a.png')).toBe(mediaUrlFor('docs/img/a.png'))
    expect(resolveMediaRef(folder, './img/a.png')).toBe(mediaUrlFor('docs/img/a.png'))
    expect(resolveMediaRef(folder, '/root.png')).toBe(mediaUrlFor('root.png'))
    expect(resolveMediaRef(folder, '../outside.png')).toBeNull()
    expect(resolveMediaRef(folder, 'https://example.com/a.png')).toBeNull()
    expect(resolveMediaRef(folder, 'file:///etc/passwd')).toBeNull()
    expect(resolveMediaRef(folder, '#anchor')).toBeNull()
    expect(resolveMediaRef(folder, 'img/a.png?raw=1#x')).toBe(mediaUrlFor('docs/img/a.png'))
  })

  // 一个文件可能在别的工作区里（收藏、独立窗口）：URL 自带自己的根，主进程再判
  // 这个根是否被放行。解析回的东西必须保留根，否则 serveMediaRequest 会按当前
  // 工作区去找，图片与 HTML 的相对资源全部 404。
  it('carries the workspace a scoped url belongs to', () => {
    const root = 'C:\\work\\项目 一'
    const url = mediaUrlFor('docs/a.md', root)
    expect(parseMediaUrl(url)).toEqual({ base: '', tail: 'docs/a.md', workspace: root })
    expect(mediaPathFromUrl(url)).toBe('docs/a.md')
    const folder = mediaDirUrlFor('site', root)
    expect(parseMediaUrl(folder)).toEqual({ base: 'site', tail: '', workspace: root })
    const image = resolveMediaRef('docs', 'img/a.png', root)
    expect(parseMediaUrl(image)).toEqual({
      base: '',
      tail: 'docs/img/a.png',
      workspace: root,
    })
  })

  it('still resolves relative images for a file from another workspace', () => {
    const root = 'C:\\work\\other'
    const html = renderToStaticMarkup(
      <Markdown content={'![shot](img/a.png)'} baseDir="docs" workspace={root} />,
    )
    expect(html).toContain(
      mediaUrlFor('docs/img/a.png', root).replaceAll('&', '&amp;'),
    )
  })
})

describe('preview zoom', () => {
  it('steps through presets and stops at the ends', () => {
    expect(stepZoom(1, 1)).toBe(1.25)
    expect(stepZoom(1, -1)).toBe(0.8)
    expect(stepZoom(ZOOM_MAX, 1)).toBe(ZOOM_MAX)
    expect(stepZoom(ZOOM_MIN, -1)).toBe(ZOOM_MIN)
    expect(stepZoom(0.9, 1)).toBe(1)
  })

  it('labels the factor as a percentage', () => {
    expect(zoomLabel(1)).toBe('100%')
    expect(zoomLabel(1.25)).toBe('125%')
    expect(zoomLabel(99)).toBe('300%')
  })

  it('only reacts to modified +/-/0', () => {
    expect(zoomShortcut('=', true)).toBe(1)
    expect(zoomShortcut('+', true)).toBe(1)
    expect(zoomShortcut('-', true)).toBe(-1)
    expect(zoomShortcut('0', true)).toBe(0)
    expect(zoomShortcut('=', false)).toBeNull()
    expect(zoomShortcut('a', true)).toBeNull()
  })
})

describe('legacy office documents', () => {
  it('classifies the formats the office engine can lay out', () => {
    expect(legacyOfficeFamilyOf('a/b/合同.doc')).toBe('word')
    expect(legacyOfficeFamilyOf('a/b/预算.XLS')).toBe('excel')
    expect(legacyOfficeFamilyOf('a/b/汇报.pps')).toBe('ppt')
    expect(legacyOfficeFamilyOf('a/b/方案.odt')).toBe('word')
    // 已经是 OOXML 或根本没有排版引擎能打开的：都不走旧格式那条路。
    expect(legacyOfficeFamilyOf('a/b/方案.docx')).toBeNull()
    expect(legacyOfficeFamilyOf('a/b/封面.pages')).toBeNull()
  })

  it('previews the other envelopes of every office family natively', () => {
    expect(previewKindOf('a/宏.docm')).toBe('docx')
    expect(previewKindOf('a/模板.dotx')).toBe('docx')
    expect(previewKindOf('a/放映.ppsx')).toBe('pptx')
    expect(previewKindOf('a/模板.potx')).toBe('pptx')
    // 二进制旧格式没有内置解析器，只能等 LibreOffice 排版。
    expect(previewKindOf('a/旧表.xlsb')).toBe('document')
    expect(previewKindOf('a/旧片.pps')).toBe('document')
  })

  it('hands a legacy file to the office engine instead of refusing it', () => {
    const legacy = preview({ path: 'docs/合同.doc', kind: 'document' })
    const withRoot = renderToStaticMarkup(
      <DocumentPreview preview={legacy} workspacePath={'E:\\proj'} />,
    )
    // 有了工作区，旧格式的第一步就是交给 LibreOffice 排版，不再是一句拒绝。
    expect(withRoot).not.toContain('这类文档还不支持应用内预览')
    expect(unavailableCopy('docs/合同.doc').title).toContain('要先由 LibreOffice 排版成 PDF 才能显示')
  })

  it('still refuses the Apple documents no engine can open', () => {
    const copy = unavailableCopy('docs/封面.pages')
    expect(copy.title).toBe('这类文档还不支持应用内预览')
    expect(copy.detail).toContain('.pages')
  })
})

describe('native layout note', () => {
  it('names the office application a user would recognise', () => {
    expect(renderEngineLabel('wps')).toBe('WPS')
    expect(renderEngineLabel('office')).toBe('Microsoft Office')
    expect(renderEngineLabel('libreoffice')).toBe('LibreOffice')
    // The bundled engine and an installed one read as the same application.
    expect(renderEngineLabel('libreoffice-kit')).toBe('LibreOffice')
    // No engine means no PDF was produced, so there is nothing to attribute.
    expect(renderEngineLabel(null)).toBe('')
  })

  it('explains a missing engine by naming the bundled LibreOffice', () => {
    const copy = renderFallbackCopy({ engine: null, reason: 'no-engine' })
    expect(copy.title).toContain('LibreOffice')
    expect(copy.detail).toContain('内置解析')
  })

  it('offers the system application when the engine failed or was skipped', () => {
    for (const reason of ['failed', 'large'] as const) {
      const copy = renderFallbackCopy({ engine: null, reason })
      expect(copy.title.length).toBeGreaterThan(0)
      expect(copy.detail).toContain('系统应用')
    }
  })

  it('keeps one generic line for every other reason', () => {
    const reasons = ['unsupported', 'missing', 'server'] as const
    const titles = reasons.map((reason) => renderFallbackCopy({ engine: null, reason }).title)
    expect(new Set(titles).size).toBe(1)
    expect(titles[0]).toBe(renderFallbackCopy(null).title)
    // A converted document needs no fallback copy at all.
    expect(renderFallbackCopy({ engine: 'wps' } as DocumentRender).title).toBe(titles[0])
  })
})

describe('FilePreviewBody', () => {
  it('puts zoom controls on every zoomable kind', () => {
    const html = renderToStaticMarkup(<FilePreviewBody preview={preview({ content: 'x' })} />)
    expect(html).toContain('preview-zoom-value')
    expect(html).toContain('100%')
    expect(html).toContain('preview-zoom-step')
  })

  it('renders markdown instead of the raw source', () => {
    const html = renderToStaticMarkup(
      <FilePreviewBody
        preview={preview({
          path: 'docs/readme.md',
          kind: 'markdown',
          content: '# 标题\n\n正文 **加粗**',
          baseUrl: mediaDirUrlFor('docs'),
        })}
      />,
    )
    expect(html).toContain('<h1>标题</h1>')
    expect(html).toContain('<strong>加粗</strong>')
    expect(html).not.toContain('preview-code')
  })

  it('offers "open in browser" for html only, and only with a workspace root', () => {
    const page = preview({
      path: 'site/index.html',
      kind: 'html',
      url: mediaFileUrlFor('site/index.html'),
      baseUrl: mediaDirUrlFor('site'),
    })
    // 本地 HTML 在沙箱 frame 里跑不起来的东西（外部接口、模块 worker）只能交给
    // 真浏览器；按钮必须在 html 且能算出根的时候出现。
    const withRoot = renderToStaticMarkup(
      <FilePreviewBody preview={page} workspacePath={'E:\\proj'} />,
    )
    expect(withRoot).toContain('浏览器打开')
    expect(withRoot).toContain('preview-window-button')

    // 算不出根就不给按钮：点了也只会报「outside the open workspace」。
    const noRoot = renderToStaticMarkup(<FilePreviewBody preview={page} />)
    expect(noRoot).not.toContain('浏览器打开')

    // 非 HTML 文件用系统默认程序打开就够了，不给第二个按钮。
    const text = renderToStaticMarkup(
      <FilePreviewBody preview={preview({ content: 'x' })} workspacePath={'E:\\proj'} />,
    )
    expect(text).not.toContain('浏览器打开')
  })

  it('keeps the standalone window button next to the browser button', () => {
    const page = preview({
      path: 'site/index.html',
      kind: 'html',
      url: mediaFileUrlFor('site/index.html'),
      baseUrl: mediaDirUrlFor('site'),
    })
    const html = renderToStaticMarkup(
      <FilePreviewBody
        preview={page}
        workspacePath={'E:\\proj'}
        onOpenWindow={() => undefined}
      />,
    )
    expect(html).toContain('浏览器打开')
    expect(html).toContain('在独立窗口打开')
  })

  it('resolves a relative image of a markdown file', () => {
    const html = renderToStaticMarkup(
      <Markdown content={'![shot](img/shot.png)'} baseDir="docs" />,
    )
    expect(html).toContain(mediaUrlFor('docs/img/shot.png'))
  })

  it('leaves a chat answer without a base dir untouched', () => {
    const html = renderToStaticMarkup(<Markdown content={'![shot](img/shot.png)'} />)
    // 图片先占位、尺寸到手才插 `<img>`（见 Markdown.tsx 的 MediaImage），
    // 所以首帧里能看到的是占位，引用本身记在 data-md-src 上。
    expect(html).toContain('data-md-src="img/shot.png"')
  })
})

describe('conversion report panel', () => {
  it('shows the counts and every degraded item with its reason', () => {
    const html = renderToStaticMarkup(
      <ConversionReportPanel
        report={{
          direction: 'import',
          sourceFormat: 'docx',
          targetFormat: 'model',
          entries: [
            { feature: '标题', fidelity: 'preserved', count: 3 },
            {
              feature: '表格样式（边框/底纹/列宽）',
              fidelity: 'degraded',
              count: 1,
              detail: '只保留行列结构与表头，样式由渲染层决定',
            },
            { feature: '空段落', fidelity: 'dropped', count: 2, detail: '空段落只表示段间距，不写入模型' },
          ],
        }}
      />,
    )
    expect(html).toContain('转换说明：降级 1 处 · 未带入 2 处（无损保留 3 处）')
    expect(html).toContain('表格样式（边框/底纹/列宽）（1）')
    expect(html).toContain('只保留行列结构与表头，样式由渲染层决定')
    expect(html).toContain('空段落（2）')
    expect(html).toContain('降级（1）')
    expect(html).toContain('未带入（2）')
    // 展开是用户主动的事：默认收着，不把预览页面顶掉
    expect(html).toContain('<details')
    expect(html).not.toContain('open=""')
  })

  it('stays out of the way when nothing was degraded or dropped', () => {
    const html = renderToStaticMarkup(
      <ConversionReportPanel
        report={{
          direction: 'import',
          sourceFormat: 'docx',
          targetFormat: 'model',
          entries: [{ feature: '标题', fidelity: 'preserved', count: 3 }],
        }}
      />,
    )
    expect(html).toBe('')
  })
})

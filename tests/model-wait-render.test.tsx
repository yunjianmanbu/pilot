import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { ModelWaitDock } from '../src/renderer/src/components/chat/model-wait'

// 断言钉的是中文源文案，先把语言钉住。
setLocale('zh-CN')

describe('ModelWaitDock', () => {
  it('显示已等待时长和两个选择', () => {
    const html = renderToStaticMarkup(
      <ModelWaitDock
        wait={{ runId: 'run-1', waitedMs: 125_000, intervalMs: 120_000, promptedAt: Date.now() }}
        onContinue={() => undefined}
        onTerminate={() => undefined}
      />,
    )
    expect(html).toContain('继续等待')
    expect(html).toContain('终止任务')
    expect(html).toContain('秒后自动继续等待')
  })
})

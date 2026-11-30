import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import { describe, expect, it } from 'vitest'
import { DeleteInstructionDialog } from '../src/renderer/src/components/DeleteInstructionDialog'
import { setLocale } from '../src/renderer/src/i18n'

// 断言的是中文文案；CI 机器默认 locale 是 en-US，先钉住再渲染。
setLocale('zh-CN')

const html = (node: ReactElement): string => renderToStaticMarkup(node)

function dialog(props: Partial<Parameters<typeof DeleteInstructionDialog>[0]> = {}) {
  return html(
    <DeleteInstructionDialog
      preview="把登录页改成深色"
      removing={4}
      busy={false}
      onCancel={() => {}}
      onConfirm={() => {}}
      {...props}
    />,
  )
}

describe('删除指令的确认弹框', () => {
  it('warns that everything generated after the instruction goes too', () => {
    const markup = dialog()
    expect(markup).toContain('删除这条指令？')
    // 用户要求的原话：这条指令之后的所有生成结果会一并删除
    expect(markup).toContain('这条指令之后的所有生成结果会一并删除。')
    // 并把「多少条」说成数字，而不是笼统的「一些」
    expect(markup).toContain('确认后会删除这条指令和它之后的 4 条消息，删除后无法恢复。')
    expect(markup).toContain('工作区文件和检查点不会被删除。')
  })

  it('shows the instruction it is about to delete', () => {
    expect(dialog()).toContain('把登录页改成深色')
  })

  it('keeps a cancel button and a destructive confirm', () => {
    const markup = dialog()
    expect(markup).toContain('取消')
    expect(markup).toContain('>删除</button>')
    // 删除是不可逆的一半，危险样式必须挂在确认按钮上
    expect(markup).toMatch(/class="button danger"[^>]*>删除<\/button>/)
    // 焦点默认落在取消上，误按回车不会删
    expect(markup).toMatch(/class="button ghost"[^>]*autofocus/)
  })

  it('drops the count wording when the instruction is the last message', () => {
    const markup = dialog({ removing: 0 })
    expect(markup).toContain('确认后这条指令会被删除，无法恢复。')
    expect(markup).not.toContain('条消息')
  })

  it('locks both buttons while the delete is running', () => {
    const markup = dialog({ busy: true })
    expect(markup).toContain('删除中…')
    // 取消也在原地保留（删除可能失败），只是不能再点第二次
    expect(markup).toMatch(/class="button ghost" disabled=""[^>]*>取消<\/button>/)
    expect(markup).toMatch(/class="button danger" disabled=""[^>]*>删除中…<\/button>/)
  })
})

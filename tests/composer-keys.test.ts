import { describe, expect, it } from 'vitest'
import { matchComposerEnter, type ComposerEnterEventLike } from '../src/renderer/src/components/chat/composer-keys'

/**
 * 输入框里 Enter 的归属：普通发送 / 以「插入当前任务」发送 / 换行。
 *
 * 这里钉住的是件容易漏的事：Ctrl+Enter 要在「排队 / 插入」没选中插入时也走插入，
 * 而 Shift+Enter 必须还是换行、中文输入法组合中的 Enter 不能当发送。
 */
describe('composer Enter handling', () => {
  const event = (over: Partial<ComposerEnterEventLike> = {}): ComposerEnterEventLike => ({
    key: 'Enter',
    ...over,
  })

  it('treats plain Enter as a normal send', () => {
    expect(matchComposerEnter(event())).toBe('send')
  })

  it('leaves Shift+Enter to the textarea as a newline', () => {
    expect(matchComposerEnter(event({ shiftKey: true }))).toBe('newline')
  })

  it('treats Ctrl+Enter and Cmd+Enter as insert-into-current-task', () => {
    expect(matchComposerEnter(event({ ctrlKey: true }))).toBe('send-insert')
    expect(matchComposerEnter(event({ metaKey: true }))).toBe('send-insert')
  })

  it('does not send while an input method is composing', () => {
    expect(matchComposerEnter(event({ isComposing: true }))).toBe('none')
    expect(matchComposerEnter(event({ ctrlKey: true, isComposing: true }))).toBe('none')
  })

  it('does not steal Alt combos (AltGr) and ignores other keys', () => {
    expect(matchComposerEnter(event({ altKey: true }))).toBe('none')
    expect(matchComposerEnter(event({ key: 'a', ctrlKey: true }))).toBe('none')
  })

  it('keeps Shift+Ctrl+Enter as a newline rather than sending', () => {
    expect(matchComposerEnter(event({ shiftKey: true, ctrlKey: true }))).toBe('newline')
  })
})

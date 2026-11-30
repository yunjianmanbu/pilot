import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  AccountAuthState,
  AccountWhoNote,
  accountSubtitle,
  accountTitle,
  shortSession,
} from '../src/renderer/src/components/BrowserAccountsPanel'
import { setLocale } from '../src/renderer/src/i18n'
import type { BrowserAccountView } from '../src/shared/browser-accounts'

// 断言钉住中文原文；CI 运行在 en-US 的 Linux 上，先固定生效语言。
setLocale('zh-CN')

function view(over: Partial<BrowserAccountView> = {}): BrowserAccountView {
  return {
    id: 'acc-1',
    platform: 'xiaohongshu',
    label: '小红书 A',
    browser: 'chrome',
    profileDir: 'C:/profiles/xhs-a',
    port: 9335,
    loginUrl: 'https://creator.xiaohongshu.com/',
    notes: '',
    sessions: [],
    createdAt: '2026-03-01T00:00:00.000Z',
    lastOpenedAt: '',
    authState: 'unknown',
    authCheckedAt: '',
    authAccountName: '',
    lease: null,
    running: false,
    owned: false,
    profileExists: true,
    ...over,
  }
}

/**
 * 这两个标签是用户判断「这个号是谁、还能不能用」的唯一依据：把未探测写成
 * 「未登录」会让人以为掉线，把昵称漏掉则同平台两个号根本分不清。
 */
describe('账号卡登录态徽标', () => {
  it('没探测过时说「还没检查登录态」，不说成已掉线', () => {
    const html = renderToStaticMarkup(<AccountAuthState account={view()} />)
    expect(html).toContain('还没检查登录态')
    expect(html).toContain('browser-account-auth is-unknown')
    expect(html).not.toContain('需要重新登录')
  })

  it('已登录时带 is-signed-in 类，颜色与文案能一起改', () => {
    const html = renderToStaticMarkup(
      <AccountAuthState account={view({ authState: 'signed-in' })} />,
    )
    expect(html).toContain('已登录')
    expect(html).toContain('is-signed-in')
  })

  it('掉登录时说「需要重新登录」', () => {
    const html = renderToStaticMarkup(
      <AccountAuthState account={view({ authState: 'signed-out' })} />,
    )
    expect(html).toContain('需要重新登录')
    expect(html).toContain('is-signed-out')
  })

  it('窗口里的昵称与登记名不同时，把真实账号名显示出来', () => {
    const account = view({ authState: 'signed-in', label: 'xhs-profile-b', authAccountName: '耀懒的嘿' })
    const html = renderToStaticMarkup(
      <>
        <AccountAuthState account={account} />
        <AccountWhoNote account={account} />
      </>,
    )
    expect(html).toContain('窗口里是「耀懒的嘿」')
    expect(html).toContain('browser-account-who')
  })

  it('昵称与登记名相同时不重复显示，避免两处一样的长文本', () => {
    const html = renderToStaticMarkup(
      <AccountWhoNote account={view({ authState: 'signed-in', authAccountName: '小红书 A' })} />,
    )
    expect(html).not.toContain('窗口里是')
    expect(html).not.toContain('browser-account-who')
  })

  it('已登录但读不到昵称时，说清楚卡片上的名字只是登记名', () => {
    const html = renderToStaticMarkup(
      <AccountWhoNote account={view({ authState: 'signed-in' })} />,
    )
    expect(html).not.toContain('窗口里是')
    expect(html).not.toContain('「」')
    expect(html).toContain('平台没给出昵称，这个号登记为「小红书 A」')
    expect(html).toContain('is-missing')
  })

  it('没探过（unknown）时不提示「平台没给出昵称」，那是没查而不是查不到', () => {
    const html = renderToStaticMarkup(<AccountWhoNote account={view()} />)
    expect(html).not.toContain('平台没给出昵称')
  })
})

/**
 * 「这是哪个号」的第一眼信息在卡片标题上：登记名往往来自目录名，
 * 同平台两个导入来的号光看目录名无法区分。
 */
describe('账号卡标题', () => {
  it('认出昵称时标题用昵称，登记名降为副标题', () => {
    const account = view({ label: 'xhs-profile-b', authAccountName: '爪爪宠记' })
    expect(accountTitle(account)).toBe('爪爪宠记')
    expect(accountSubtitle(account)).toBe('登记名「xhs-profile-b」')
  })

  it('没昵称时标题回落到登记名，副标题给 id 方便核对', () => {
    const account = view({ label: 'xhs-profile-b' })
    expect(accountTitle(account)).toBe('xhs-profile-b')
    expect(accountSubtitle(account)).toBe('acc-1')
  })

  it('昵称全是空格时不把空白当名字', () => {
    const account = view({ label: 'xhs-profile-b', authAccountName: '   ' })
    expect(accountTitle(account)).toBe('xhs-profile-b')
    expect(accountSubtitle(account)).toBe('acc-1')
  })

  /**
   * 真实存在的数据状态：升级前落盘的记录根本没有 authAccountName 字段，
   * 读盘归一之前它会以 undefined 进入渲染层，这里钉住「不崩且退回登记名」。
   */
  it('字段缺失（undefined）时退回登记名，不报错也不显示空标题', () => {
    const account = { ...view({ label: '微信公众平台-爪爪宠记' }) }
    delete (account as unknown as Record<string, unknown>).authAccountName
    expect(accountTitle(account)).toBe('微信公众平台-爪爪宠记')
    expect(accountSubtitle(account)).toBe('acc-1')
  })

  it('字段缺失且已登录时，兜底文案仍说清「这个号登记为哪个名字」', () => {
    const account = { ...view({ label: '淘宝（购物攻略 profile）', authState: 'signed-in' }) }
    delete (account as unknown as Record<string, unknown>).authAccountName
    const html = renderToStaticMarkup(<AccountWhoNote account={account} />)
    expect(html).toContain('平台没给出昵称，这个号登记为「淘宝（购物攻略 profile）」')
  })
})

/**
 * 会话 id 是 36 字符的 UUID：原样放进右上角徽标会把同一行的标题挤成一列竖排
 * （真实截图里标题每行只剩一个字）。徽标只留前 8 位，全文留在 title 提示里。
 */
describe('会话 id 缩写', () => {
  it('长 id 只留前 8 位，带省略号', () => {
    expect(shortSession('134e333c-e295-4211-8b53-4c20ec8c5d0a')).toBe('134e333c…')
  })

  it('短 id 原样保留，不补省略号', () => {
    expect(shortSession('abc123')).toBe('abc123')
  })

  it('空值不丢成 undefined', () => {
    expect(shortSession('')).toBe('')
  })
})

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { openActionFor } from '../src/renderer/src/components/BrowserAccountsPanel'
import { setLocale } from '../src/renderer/src/i18n'
import type { BrowserAccountView } from '../src/shared/browser-accounts'

setLocale('zh-CN')

function view(over: Partial<BrowserAccountView> = {}): BrowserAccountView {
  return {
    id: 'zhihu-1bzl',
    platform: 'zhihu',
    platformLabel: '知乎',
    label: '知乎-新号',
    browser: 'chrome',
    profileDir: 'C:/profiles/zhihu-b',
    port: 9346,
    loginUrl: 'https://www.zhihu.com/',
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

const OTHER_LEASE = { sessionId: 'ceba339a-20a8-48f3-bf42-9a9f4bf8aebc', since: '2026-12-21T12:11:27.426Z' }

/**
 * 左下角「账号」是全局入口，不属于任何一个会话：点「打开」只把窗口拉起来，
 * 既不查会话租约，也不把账号绑到当前会话。
 */
describe('账号卡「打开」按钮：只看窗口开没开，不受会话租约限制', () => {
  it('被别的会话占着也照样说「打开」，不显示「接管并打开」', () => {
    expect(openActionFor(view({ lease: OTHER_LEASE }))).toEqual({ label: '打开' })
  })

  it('被别的会话占着但窗口已开：说「切到窗口」', () => {
    expect(openActionFor(view({ lease: OTHER_LEASE, running: true }))).toEqual({ label: '切到窗口' })
  })

  it('没有租约时：没开窗口说「打开」，开着说「切到窗口」', () => {
    expect(openActionFor(view())).toEqual({ label: '打开' })
    expect(openActionFor(view({ running: true }))).toEqual({ label: '切到窗口' })
  })
})

describe('统一账号入口源码：打开与导入都不自动绑定当前会话', () => {
  const source = readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'src', 'components', 'BrowserAccountsPanel.tsx'),
    'utf8',
  )
  const stripComments = (text: string) =>
    text
      .split('\n')
      .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
      .join('\n')
  const openBlock = stripComments(
    source.slice(source.indexOf('const openAccount = useCallback('), source.indexOf('const toggleBind = useCallback(')),
  )
  const importBlock = stripComments(
    source.slice(source.indexOf('const importCandidate = useCallback('), source.indexOf('if (!snap) {')),
  )

  it('openAccount 只传账号 id，不带 bindSessionId 与 takeOver', () => {
    expect(openBlock).toContain('window.pilot.browserAccounts.open(account.id)')
    expect(openBlock).not.toContain('bindSessionId')
    expect(openBlock).not.toContain('takeOver')
  })

  it('导入账号只登记入账号库，不再调用会话绑定', () => {
    expect(importBlock).toContain('window.pilot.browserAccounts.save(')
    expect(importBlock).not.toContain('browserAccounts.bind(')
    expect(importBlock).not.toContain('并绑定到本会话')
  })

  it('导入按钮固定写「导入这个账号」，不随会话变化', () => {
    expect(source).not.toContain("sessionId ? t('导入并绑定本会话') : t('导入这个账号')")
  })
})

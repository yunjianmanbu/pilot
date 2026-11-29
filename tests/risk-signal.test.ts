import { afterEach, describe, expect, it } from 'vitest'
import {
  blockedSignals,
  clearRiskCooldown,
  describeRiskSignals,
  detectRiskSignals,
  formatCooldownRemaining,
  noteRiskBlock,
  RISK_COOLDOWN_MS,
  riskCooldown,
  riskProbeExpression,
  type RiskSnapshot,
} from '../src/main/browser/risk-signal'

function snapshot(overrides: Partial<RiskSnapshot> = {}): RiskSnapshot {
  return {
    url: 'https://s.taobao.com/search?q=ssd',
    title: 'ssd_淘宝搜索',
    text: '综合 销量 价格 包邮 天猫 淘宝 店铺 筛选',
    frames: [],
    hits: [],
    passwordInput: false,
    ...overrides,
  }
}

describe('detectRiskSignals', () => {
  it('reports nothing for an ordinary search results page', () => {
    expect(detectRiskSignals(snapshot())).toEqual([])
  })

  it('blocks on a punish / captcha url even when the body text is empty', () => {
    const signals = detectRiskSignals(
      snapshot({ url: 'https://s.taobao.com/punish?x=1', text: '' }),
    )
    expect(signals.map((signal) => signal.id)).toContain('url-punish')
    expect(blockedSignals(signals).length).toBeGreaterThan(0)
    expect(signals[0]?.severity).toBe('blocked')
  })

  it('blocks on a captcha iframe that the platform injected', () => {
    const signals = detectRiskSignals(
      snapshot({ frames: ['https://g.alicdn.com/sd/ncpc/verify.html?t=1'] }),
    )
    expect(signals.map((signal) => signal.id)).toContain('frame-captcha')
    expect(blockedSignals(signals)).toHaveLength(1)
  })

  it('blocks on a visible slider container', () => {
    const signals = detectRiskSignals(snapshot({ hits: ['#nc_1_wrapper'] }))
    expect(signals.map((signal) => signal.id)).toContain('element-captcha')
  })

  it('blocks on slider wording the page shows while a challenge is open', () => {
    const signals = detectRiskSignals(
      snapshot({ text: '请输入以下信息 请拖动滑块完成验证 然后点击确认' }),
    )
    expect(blockedSignals(signals).map((signal) => signal.id)).toContain('text-slider')
    expect(signals[0]?.evidence).toContain('拖动滑块')
  })

  it('keeps a bare mention of 验证码 as a warning so normal pages are not blocked', () => {
    const signals = detectRiskSignals(snapshot({ text: '输入手机号获取短信验证码' }))
    expect(blockedSignals(signals)).toEqual([])
    expect(signals.map((signal) => signal.id)).toContain('text-captcha-word')
    expect(signals[0]?.severity).toBe('warn')
  })

  it('does not treat an ordinary "verify" iframe as a challenge', () => {
    const signals = detectRiskSignals(
      snapshot({ frames: ['https://example.com/verify/status.html'] }),
    )
    expect(signals).toEqual([])
  })

  it('flags a redirect to the login entry as a warning, not a block', () => {
    const signals = detectRiskSignals(
      snapshot({
        url: 'https://login.taobao.com/member/login.jhtml?redirect=1',
        title: '淘宝网 - 淘！我喜欢',
        passwordInput: true,
      }),
    )
    const login = signals.find((signal) => signal.id === 'login-required')
    expect(login?.severity).toBe('warn')
    expect(blockedSignals(signals)).toEqual([])
  })

  it('reports a single signal per evidence class instead of repeating it', () => {
    const signals = detectRiskSignals(
      snapshot({
        text: '拖动滑块 滑动验证 人机验证',
        hits: ['#nc_1_wrapper', '.nc-container'],
        frames: ['https://x/punish/1'],
      }),
    )
    const ids = signals.map((signal) => signal.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.filter((id) => id.startsWith('text-'))).toHaveLength(1)
  })

  it('describes signals in one readable line', () => {
    const line = describeRiskSignals([
      { id: 'element-captcha', label: '滑块容器', severity: 'blocked', evidence: '#nc_1_wrapper' },
    ])
    expect(line).toBe('element-captcha: 滑块容器（#nc_1_wrapper）')
  })
})

describe('riskProbeExpression', () => {
  it('collects the four evidence classes with hard caps', () => {
    const expression = riskProbeExpression()
    expect(expression).toContain('document.body.innerText')
    expect(expression).toContain('querySelectorAll(\'iframe\')')
    expect(expression).toContain('nc_1')
    expect(expression).toContain('passwordInput')
    expect(expression).toContain('slice(0, 4000)')
  })
})

describe('risk cooldown', () => {
  afterEach(() => clearRiskCooldown())

  it('reports nothing for a port that never triggered', () => {
    expect(riskCooldown(9337)).toBeNull()
  })

  it('remembers a block and expires it after the cooldown window', () => {
    const now = 1_000_000
    const until = noteRiskBlock(9337, [
      { id: 'text-slider', label: '滑块', severity: 'blocked', evidence: '拖动滑块' },
    ], now)
    expect(until).toBe(now + RISK_COOLDOWN_MS)
    const active = riskCooldown(9337, now + 60_000)
    expect(active?.remainingMs).toBe(RISK_COOLDOWN_MS - 60_000)
    expect(active?.ids).toEqual(['text-slider'])
    expect(riskCooldown(9337, until)).toBeNull()
    expect(riskCooldown(9337, until + 1)).toBeNull()
  })

  it('keeps accounts apart by port so one blocked window does not stop another', () => {
    const now = 2_000_000
    noteRiskBlock(9337, [{ id: 'url-punish', label: '验证页', severity: 'blocked', evidence: 'punish' }], now)
    expect(riskCooldown(9337, now + 1)).not.toBeNull()
    expect(riskCooldown(9336, now + 1)).toBeNull()
  })

  it('can be cleared for a single port', () => {
    const now = 3_000_000
    noteRiskBlock(9337, [{ id: 'url-punish', label: '验证页', severity: 'blocked', evidence: 'punish' }], now)
    noteRiskBlock(9336, [{ id: 'url-punish', label: '验证页', severity: 'blocked', evidence: 'punish' }], now)
    clearRiskCooldown(9337)
    expect(riskCooldown(9337, now + 1)).toBeNull()
    expect(riskCooldown(9336, now + 1)).not.toBeNull()
  })

  it('renders the remaining time in minutes, never zero', () => {
    expect(formatCooldownRemaining(20_000)).toBe('1 分钟')
    expect(formatCooldownRemaining(90_000)).toBe('2 分钟')
    expect(formatCooldownRemaining(30 * 60_000)).toBe('30 分钟')
  })
})

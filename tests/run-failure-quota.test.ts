import { describe, expect, it } from 'vitest'
import {
  classifyRunFailure,
  failureAction,
  fatalProviderText,
} from '../src/shared/run-failure'

/**
 * 额度用尽（配额墙）与瞬时限流用的是同一个 429，但只有前者重放无用。
 *
 * 下方五条 429 文案都是本机记录里的真实格式（`%APPDATA%\Pilot Dev\runs\`，
 * 时间戳与 request id 已截断，账号已脱敏）：1302 是放慢就能过的瞬时限速，
 * 1308/1310 是 5 小时与周月额度墙，1113 与 Moonshot 那句是账户余额为 0。
 * 改动前它们全落在可重试分支，于是额度用完后的自动续跑会再拉起下一轮，
 * 重复撞同一面墙。
 */
const QUOTA_5H =
  'GLM rate limit reached (429). Wait a moment and retry. [1308][已达到 5 小时的使用上限。您的限额将在 2026-12-07 18:51:35 重置。][20261207161741ba83a34202904f8f]'
const QUOTA_WEEK =
  'GLM rate limit reached (429). Wait a moment and retry. [1310][您已达到每周/每月使用上限，您的限额将在 2026-12-11 10:13:56 重置。][2026120909220922aec3c0a79c464d]'
const NO_BALANCE =
  'GLM rate limit reached (429). Wait a moment and retry. 余额不足或无可用资源包,请充值。'
const TRANSIENT_RATE =
  'GLM rate limit reached (429). Wait a moment and retry. [1302][您的账户已达到速率限制，请您控制请求频率][202612071501346c92be86db394c59]'
/** 同一件事的英文写法：余额见底，要求立刻充值。本机记录里出现 4 次。 */
const NO_CREDIT_EN =
  'Moonshot rate limit reached (429). Wait a moment and retry. Your credit balance is running low for account <org-redacted>, please recharge immediately to avoid service disruption'

describe('额度用尽与瞬时限流分开', () => {
  it('stops auto-continue on an exhausted quota, keeps it retryable on a plain rate limit', () => {
    expect(fatalProviderText(QUOTA_5H)).toBe(true)
    expect(fatalProviderText(QUOTA_WEEK)).toBe(true)
    // 放慢请求就能过：这一条必须继续可重试，否则正常的限速会把续跑停掉。
    expect(fatalProviderText(TRANSIENT_RATE)).toBe(false)
  })

  it('classifies quota exhaustion as config so the bar explains it', () => {
    expect(classifyRunFailure('failed', QUOTA_5H)).toBe('config')
    expect(classifyRunFailure('failed', QUOTA_WEEK)).toBe('config')
    expect(classifyRunFailure('failed', TRANSIENT_RATE)).toBe('unknown')
  })

  it('asks the user to wait or switch models instead of editing the key', () => {
    expect(failureAction(QUOTA_5H)).toBe('quota')
    expect(failureAction(QUOTA_WEEK)).toBe('quota')
    expect(failureAction(TRANSIENT_RATE)).toBeNull()
  })

  it('treats a 429 that says the account is out of credit as a balance problem', () => {
    // 充值才能解决；当成限流重试只会再花同样一次请求再撞一次。
    expect(fatalProviderText(NO_BALANCE)).toBe(true)
    expect(classifyRunFailure('failed', NO_BALANCE)).toBe('config')
    expect(failureAction(NO_BALANCE)).toBe('balance')
  })

  it('also understands the English balance wording, which is also a 429', () => {
    expect(fatalProviderText(NO_CREDIT_EN)).toBe(true)
    expect(classifyRunFailure('failed', NO_CREDIT_EN)).toBe('config')
    expect(failureAction(NO_CREDIT_EN)).toBe('balance')
  })

  it('also understands the English quota wording of OpenAI-compatible relays', () => {
    expect(failureAction('Request failed (429): You exceeded your current quota, please check your plan')).toBe(
      'quota',
    )
    expect(fatalProviderText('rate limit reached (429). Please slow down')).toBe(false)
  })
})

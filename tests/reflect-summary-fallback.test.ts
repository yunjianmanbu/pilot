import { describe, expect, it } from 'vitest'
import {
  REFLECTION_EMPTY_SUMMARY,
  parseReflectionOutput,
  salvageReflectionSummary,
} from '../src/main/reflect/prompt'

/**
 * 本机 30 份反思报告里有 14 份（47%）的 summary 是 JSON 原文或空串：
 * 模型输出被截断时 JSON.parse 失败，原来的兜底直接把整段原文抄进摘要，
 * 结果面板上一条可读结论都没有。这些用例钉住「解析失败也要给人一句话」。
 */
describe('parseReflectionOutput fallback', () => {
  it('salvages the summary field from a truncated JSON payload', () => {
    const truncated =
      '{"summary":"本轮工具调用失败集中在 spawn EINVAL，建议先修启动方式","findings":[{"title":"run_shell 启动 .cmd 失败","sev'
    const result = parseReflectionOutput(truncated)
    expect(result.summary).toBe('本轮工具调用失败集中在 spawn EINVAL，建议先修启动方式')
    expect(result.findings).toHaveLength(0)
  })

  it('never returns a raw JSON blob as the summary', () => {
    const broken = '{"findings":[{"title":"x","detail":{"a":1}},'
    const result = parseReflectionOutput(broken)
    expect(result.summary).not.toContain('{')
    expect(result.summary).not.toContain('"title"')
    expect(result.summary).toBe(REFLECTION_EMPTY_SUMMARY)
    expect(salvageReflectionSummary(broken)).toBe(REFLECTION_EMPTY_SUMMARY)
  })

  it('keeps a plain-prose answer and leaves an empty reply empty', () => {
    expect(parseReflectionOutput('这一轮没有值得注意的问题。').summary).toBe('这一轮没有值得注意的问题。')
    // 空输入 = 模型什么都没回，保持既有契约（不是「解析失败」）。
    expect(parseReflectionOutput('')).toEqual({ summary: '', findings: [] })
    expect(parseReflectionOutput('   ')).toEqual({ summary: '', findings: [] })
  })

  it('still parses a healthy payload unchanged', () => {
    const result = parseReflectionOutput(
      JSON.stringify({
        summary: '三处工具失败都来自启动方式',
        findings: [
          {
            topic: 'execution-efficiency',
            severity: 'high',
            observation: 'spawn EINVAL 反复出现',
            suggestion: '改用 cmd /c 启动 .cmd',
          },
        ],
      }),
    )
    expect(result.summary).toBe('三处工具失败都来自启动方式')
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0]!.topic).toBe('execution-efficiency')
  })
})

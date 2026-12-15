// `read_file` 的批量读取（`paths`）有两条边界必须有测试守着：
//   1. 执行层：一次调用真的返回多个文件，单个失败不毁整批，超量文件明确回报未读取；
//   2. 权限层：批量里的每一个路径都要过隐私边界与 deny 规则，allow 规则只在
//      整批都落在规则里时才放行——否则 `paths` 就是绕开路径规则的旁门。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  executePilotTool,
  pilotTools,
  READ_FILE,
  type ToolHost,
} from '../src/main/agent/tools'
import { evaluatePermission } from '../src/main/agent/permissions'
import type { AgentToolDefinition, ApprovalMode, PermissionRules, ToolCall } from '../src/shared/types'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    await rm(cleanups.pop() as string, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-read-batch-'))
  cleanups.push(dir)
  return dir
}

function host(root: string): ToolHost {
  return {
    root,
    remember: async () => ({ id: 'memory-1' }),
    updatePlan: () => undefined,
    proposeSelfUpdate: async () => ({ version: 1 }),
  }
}

const tools = new Map(pilotTools.map((tool) => [tool.name, tool]))

function tool(name: string): AgentToolDefinition {
  const found = tools.get(name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

function evaluate(
  args: Record<string, unknown>,
  rules: PermissionRules = { allow: [], ask: [], deny: [] },
  options: { mode?: ApprovalMode; fullAutonomy?: boolean; privatesOpen?: boolean } = {},
) {
  const call: ToolCall = { id: 'call-1', name: READ_FILE, arguments: args }
  return evaluatePermission({
    mode: options.mode ?? 'auto',
    tool: tool(READ_FILE),
    call,
    workspacePath: process.cwd(),
    rules,
    sandboxed: false,
    sandboxAutoAllow: true,
    fullAutonomy: options.fullAutonomy === true,
    ...(options.privatesOpen === true ? { privatesOpen: true } : {}),
  })
}

describe('read_file 批量读取', () => {
  it('reads several files in one call and keeps each section labelled', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'a.ts'), 'const a = 1\n')
    await writeFile(join(dir, 'b.ts'), 'const b = 2\n')

    const result = await executePilotTool(
      READ_FILE,
      { paths: ['a.ts', 'b.ts'] },
      host(dir),
      new AbortController().signal,
    )
    expect(result.ok).toBe(true)
    expect(result.output).toContain('===== a.ts =====')
    expect(result.output).toContain('const a = 1')
    expect(result.output).toContain('const b = 2')
    expect(result.metadata?.['readFiles']).toBe(2)
  })

  it('keeps the files it could read when one path does not exist', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'ok.ts'), 'export const ok = true\n')

    const result = await executePilotTool(
      READ_FILE,
      { paths: ['missing.ts', 'ok.ts'] },
      host(dir),
      new AbortController().signal,
    )
    expect(result.ok).toBe(true)
    expect(result.output).toContain('export const ok = true')
    expect(result.output).toContain('未读到 1 个文件')
    expect(result.output).toContain('missing.ts')
  })

  it('reports the files it skipped instead of truncating them silently', async () => {
    const dir = await tempDir()
    const paths: string[] = []
    // 26 个路径超过单次上限（24）：多出来的两个必须以「未读取」回报。
    for (let index = 0; index < 26; index += 1) {
      const name = `f${index}.ts`
      await writeFile(join(dir, name), `export const v${index} = ${index}\n`)
      paths.push(name)
    }

    const result = await executePilotTool(
      READ_FILE,
      { paths },
      host(dir),
      new AbortController().signal,
    )
    expect(result.ok).toBe(true)
    expect(result.metadata?.['truncated']).toBe(true)
    expect(result.output).toContain('一次最多读 24 个文件')
  })

  it('still reads a single file through path', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'one.ts'), 'export const one = 1\n')
    const result = await executePilotTool(
      READ_FILE,
      { path: 'one.ts' },
      host(dir),
      new AbortController().signal,
    )
    expect(result.ok).toBe(true)
    expect(result.output).toContain('export const one = 1')
  })
})

describe('批量路径的权限边界', () => {
  const PRIVATE_KEY = '~/.ssh/id_ed25519'

  it('denies a batch that contains a private path anywhere', () => {
    expect(evaluate({ paths: ['src/a.ts', PRIVATE_KEY] }, undefined, { fullAutonomy: true }).action).toBe(
      'deny',
    )
    // 受托伙伴会话只放开私隐，不放开别的；这里验证开关仍按逐路径生效。
    expect(
      evaluate({ paths: ['src/a.ts', PRIVATE_KEY] }, undefined, {
        fullAutonomy: true,
        privatesOpen: true,
      }).action,
    ).not.toBe('deny')
  })

  it('applies a deny rule when any path in the batch matches', () => {
    const verdict = evaluate({ paths: ['src/a.ts', 'secrets/key.txt'] }, {
      allow: [],
      ask: [],
      deny: ['Read(secrets/**)'],
    })
    expect(verdict.action).toBe('deny')
  })

  it('only auto-allows a batch when every path is covered by the allow rule', () => {
    // 只读工具在大多数模式下会被模式本身放行，所以这里看的是「规则有没有命中」：
    // dontAsk 下只有显式 allow 规则才能得出 source 'rule'。
    const partial = evaluate(
      { paths: ['src/a.ts', 'test/b.ts'] },
      { allow: ['Read(src/**)'], ask: [], deny: [] },
      { mode: 'dontAsk' },
    )
    expect(partial.source).not.toBe('rule')

    const covered = evaluate(
      { paths: ['src/a.ts', 'src/b.ts'] },
      { allow: ['Read(src/**)'], ask: [], deny: [] },
      { mode: 'dontAsk' },
    )
    expect(covered.action).toBe('allow')
    expect(covered.source).toBe('rule')
  })
})

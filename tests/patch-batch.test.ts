// `apply_patch` 的批量改写（`files: [{path, edits}]`）守着两条边界：
//   1. 执行层：一次调用真的改动多个文件，单个文件失败不回滚已改的、也不拖累其余，
//      超量文件明确回报没改；单文件 `path` 形式完全不变；
//   2. 权限层：批量里的每个路径都要过隐私边界与 deny 规则。
// 这两条与 read_file 的 `paths` 同一口径：批量参数不能成为绕开路径规则的后门。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { executePilotTool, pilotTools, APPLY_PATCH, type ToolHost } from '../src/main/agent/tools'
import { evaluatePermission } from '../src/main/agent/permissions'
import type { AgentToolDefinition, ApprovalMode, PermissionRules, ToolCall } from '../src/shared/types'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    await rm(cleanups.pop() as string, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-patch-batch-'))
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
  const call: ToolCall = { id: 'call-1', name: APPLY_PATCH, arguments: args }
  return evaluatePermission({
    mode: options.mode ?? 'auto',
    tool: tool(APPLY_PATCH),
    call,
    workspacePath: process.cwd(),
    rules,
    sandboxed: false,
    sandboxAutoAllow: true,
    fullAutonomy: options.fullAutonomy === true,
    ...(options.privatesOpen === true ? { privatesOpen: true } : {}),
  })
}

describe('apply_patch 批量改写', () => {
  it('patches several files in one call and reports each one', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n')
    await writeFile(join(dir, 'b.js'), 'export const b = 2\n')

    const result = await executePilotTool(
      APPLY_PATCH,
      {
        files: [
          { path: 'a.js', edits: [{ oldText: 'const a = 1', newText: 'const a = 10' }] },
          { path: 'b.js', edits: [{ oldText: 'const b = 2', newText: 'const b = 20' }] },
        ],
      },
      host(dir),
      new AbortController().signal,
    )

    expect(result.ok).toBe(true)
    expect(await readFile(join(dir, 'a.js'), 'utf8')).toContain('const a = 10')
    expect(await readFile(join(dir, 'b.js'), 'utf8')).toContain('const b = 20')
    expect(result.output).toContain('a.js')
    expect(result.output).toContain('b.js')
    expect(result.metadata?.['patchedFiles']).toBe(2)
  })

  it('keeps the files it already wrote when another one fails', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'good.js'), 'export const good = 1\n')

    const result = await executePilotTool(
      APPLY_PATCH,
      {
        files: [
          { path: 'good.js', edits: [{ oldText: 'const good = 1', newText: 'const good = 2' }] },
          // oldText 不存在：这个文件必须失败，但不能把上面那次的写入撤掉。
          { path: 'good.js', edits: [{ oldText: 'NOT IN FILE', newText: 'x' }] },
        ],
      },
      host(dir),
      new AbortController().signal,
    )

    expect(result.ok).toBe(true)
    expect(await readFile(join(dir, 'good.js'), 'utf8')).toContain('const good = 2')
    expect(result.output).toContain('未改动 1 个文件')
    expect(result.metadata?.['patchedFiles']).toBe(1)
  })

  it('fails only when no file could be patched', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'x.js'), 'export const x = 1\n')

    const result = await executePilotTool(
      APPLY_PATCH,
      { files: [{ path: 'x.js', edits: [{ oldText: 'MISSING', newText: 'y' }] }] },
      host(dir),
      new AbortController().signal,
    )

    expect(result.ok).toBe(false)
    expect(result.error).toContain('No file could be patched')
  })

  it('reports the files beyond the per-call cap instead of patching them silently', async () => {
    const dir = await tempDir()
    const files: Array<Record<string, unknown>> = []
    for (let index = 0; index < 10; index += 1) {
      const name = `f${index}.js`
      await writeFile(join(dir, name), `export const v${index} = ${index}\n`)
      files.push({ path: name, edits: [{ oldText: `= ${index}`, newText: `= ${index + 100}` }] })
    }

    const result = await executePilotTool(
      APPLY_PATCH,
      { files },
      host(dir),
      new AbortController().signal,
    )

    expect(result.ok).toBe(true)
    expect(result.metadata?.['patchedFiles']).toBe(8)
    expect(result.output).toContain('一次最多改 8 个文件')
    // 超出上限的两个文件必须保持原样，不能悄悄改掉。
    expect(await readFile(join(dir, 'f9.js'), 'utf8')).toContain('const v9 = 9')
  })

  it('still patches a single file through path + edits', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'one.js'), 'export const one = 1\n')
    const result = await executePilotTool(
      APPLY_PATCH,
      { path: 'one.js', edits: [{ oldText: 'const one = 1', newText: 'const one = 7' }] },
      host(dir),
      new AbortController().signal,
    )
    expect(result.ok).toBe(true)
    expect(await readFile(join(dir, 'one.js'), 'utf8')).toContain('const one = 7')
  })
})

describe('批量改写的权限边界', () => {
  const PRIVATE_KEY = '~/.ssh/id_ed25519'

  it('denies a batch that contains a private path anywhere', () => {
    const verdict = evaluate(
      {
        files: [
          { path: 'src/a.ts', edits: [{ oldText: 'a', newText: 'b' }] },
          { path: PRIVATE_KEY, edits: [{ oldText: 'a', newText: 'b' }] },
        ],
      },
      undefined,
      { fullAutonomy: true },
    )
    expect(verdict.action).toBe('deny')
  })

  it('applies a deny rule when any file in the batch matches', () => {
    const verdict = evaluate(
      {
        files: [
          { path: 'src/a.ts', edits: [{ oldText: 'a', newText: 'b' }] },
          { path: 'secrets/key.txt', edits: [{ oldText: 'a', newText: 'b' }] },
        ],
      },
      { allow: [], ask: [], deny: ['Edit(secrets/**)'] },
    )
    expect(verdict.action).toBe('deny')
  })
})

// 避免「导入未使用」在 lint 层面被当成噪声
void mkdir

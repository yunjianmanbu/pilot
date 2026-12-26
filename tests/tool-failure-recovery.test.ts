// 失败提示的可修复性：报错要能让下一次调用一次就成功，而不是让模型再猜一遍。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyEdit } from '../src/main/workspace/patch'
import { spawnFailureHint, formatSpawnFailure, shellLineHint, splitPlainCommandLine } from '../src/main/workspace/commands'
import { resolveShimLaunch, shimSafeArguments } from '../src/main/workspace/windows-shim'
import { executePilotTool, WRITE_FILE, type ToolHost } from '../src/main/agent/tools'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    await rm(cleanups.pop() as string, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-recovery-'))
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

const FILE = [
  'export function greet(name: string) {',
  '  const trimmed = name.trim()',
  '  return `hello ${trimmed}`',
  '}',
  '',
  'export function bye() {',
  '  return "bye"',
  '}',
  '',
].join('\n')

describe('apply_patch failure recovery', () => {
  it('hands back a block that can be pasted verbatim as oldText', () => {
    // 首行命中、整段对不上：模型最容易犯的错（少抄了中间一行 / 引号写错）。
    const attempted = ['  const trimmed = name.trim()', '  return "hello ${trimmed}"'].join('\n')
    const failed = applyEdit(FILE, { oldText: attempted, newText: 'x', replaceAll: false })
    expect(failed.ok).toBe(false)
    if (failed.ok) return

    const marker = 'Or paste this block verbatim as oldText'
    expect(failed.error).toContain(marker)
    const block = failed.error.slice(failed.error.indexOf(marker))
    const pasted = block.slice(block.indexOf('\n') + 1).split('\n').slice(0, 2).join('\n')

    // 粘回来的原文必须真的能匹配，否则这段提示只是让人多读一遍。
    const retried = applyEdit(FILE, { oldText: pasted, newText: '  return `hi ${trimmed}`', replaceAll: false })
    expect(retried.ok).toBe(true)
  })

  it('keeps the recovery block free of line-number prefixes', () => {
    const failed = applyEdit(FILE, { oldText: '  return `hello ${trimmed}`\nexport function nope() {}', newText: 'x', replaceAll: false })
    expect(failed.ok).toBe(false)
    if (failed.ok) return
    const tail = failed.error.slice(failed.error.indexOf('Or paste this block verbatim'))
    expect(tail).not.toMatch(/^\s*>?\s*\d+\|/m)
  })
})

describe('spawn failure hints', () => {
  it('points at run_shell for the Windows .cmd shims only', () => {
    expect(spawnFailureHint('ENOENT')).toContain('run_shell')
    expect(spawnFailureHint('EINVAL')).toContain('run_shell')
    if (process.platform === 'win32') expect(spawnFailureHint('ENOENT')).toContain('.cmd')
  })

  it('names the shell for POSIX commands that have no .exe on Windows', () => {
    // cov8 真实轨迹：run_command { command: "ls -R src test" } → 切出 `ls` → ENOENT，
    // 提示却说 npm/.cmd 垫片，模型接着去找 ls.exe。
    if (process.platform === 'win32') {
      const hint = spawnFailureHint('ENOENT', 'ls')
      expect(hint).toContain('run_shell')
      expect(hint).toContain('ls')
      expect(hint).not.toContain('.cmd')
      // 真正的 .cmd 垫片仍按原口径提示。
      expect(spawnFailureHint('ENOENT', 'npm')).toContain('.cmd')
      expect(spawnFailureHint('ENOENT', 'C:/Program Files/nodejs/ls')).toContain('run_shell')
    }
    expect(spawnFailureHint('ENOENT', 'ls')).toContain('run_shell')
    expect(spawnFailureHint('EACCES', 'ls')).toBe('')
  })

  it('stays silent for failures that are not a missing executable', () => {
    // 权限、端口占用这类失败跟「换哪个工具」无关，多一句话只会干扰判断。
    expect(spawnFailureHint('EACCES')).toBe('')
    expect(spawnFailureHint(undefined)).toBe('')
  })

  it('names run_shell when a whole shell line was passed as command', () => {
    // 真实轨迹：run_command { command: "ls -R src test" }，提示原来只讲 .cmd 垫片。
    const line = shellLineHint('ls -R src test')
    expect(line).toContain('run_shell')
    expect(shellLineHint('C:/No Such Dir/node.exe')).toContain('run_shell')

    // 只是可执行文件名或现存带空格路径时不加这句。
    expect(shellLineHint('node')).toBe('')
    expect(shellLineHint(process.execPath)).toBe('')
  })

  it('lets the shell-line hint win over the .cmd shim wording', () => {
    const formatted = formatSpawnFailure(
      'Failed to start "ls -R src test": spawn ls -R src test ENOENT',
      'ENOENT',
      shellLineHint('ls -R src test'),
    )
    expect(formatted.split('\n')[0]).toContain('run_shell')
    expect(formatted.split('\n')[0]).not.toContain('.cmd')
  })

  it('splits a plain command line into argv and leaves shell syntax alone', () => {
    // 真实轨迹：run_command { command: "ls -la src" } / { command: "node --test" }。
    expect(splitPlainCommandLine('ls -la src', [])).toEqual({ command: 'ls', args: ['-la', 'src'] })
    expect(splitPlainCommandLine('node --test', [])).toEqual({ command: 'node', args: ['--test'] })

    // 引号里的载荷原样作为一个 argv（真实轨迹：run_command { command: 'node --input-type=module -e "…"' }）。
    expect(splitPlainCommandLine('node --input-type=module -e "import x"', [])).toEqual({
      command: 'node',
      args: ['--input-type=module', '-e', 'import x'],
    })
    expect(splitPlainCommandLine("python -c 'print(1)'", [])).toEqual({ command: 'python', args: ['-c', 'print(1)'] })
    expect(splitPlainCommandLine(String.raw`"C:\Program Files\nodejs\node.exe" -v`, [])).toEqual({
      command: String.raw`C:\Program Files\nodejs\node.exe`,
      args: ['-v'],
    })

    // 展开、转义、重定向、管道、换行、前置赋值、已经给了 args：一律不切，交回 shellLineHint。
    expect(splitPlainCommandLine('node -e "console.log($HOME)"', [])).toBeNull()
    expect(splitPlainCommandLine(String.raw`node -e "console.log(\"a\")"`, [])).toBeNull()
    expect(splitPlainCommandLine('npm test && echo ok', [])).toBeNull()
    expect(splitPlainCommandLine('FOO=1 node x', [])).toBeNull()
    expect(splitPlainCommandLine('ls -la src', ['-x'])).toBeNull()
    expect(splitPlainCommandLine('node', [])).toBeNull()
  })

  it('puts the hint on the first line, before the command line', () => {
    // 真实会话里 run_command 跑 npm 连续两次 ENOENT 后才改用 run_shell：提示原先缀在
    // 「Failed to start \"npm\" (working directory: …)」后面，模型只读到首段就下了判断。
    const formatted = formatSpawnFailure('Failed to start "npm": spawn npm ENOENT', 'ENOENT')
    const first = formatted.split('\n')[0] ?? ''
    expect(first).toContain('run_shell')
    expect(formatted).toContain('Failed to start "npm"')
    expect(formatSpawnFailure('boom', 'EACCES')).toBe('boom')
  })
})

describe('Windows .cmd shim resolution', () => {
  it('keeps quotes, percent signs and newlines out of the cmd.exe path', async () => {
    expect(shimSafeArguments(['test', '--run'])).toBe(true)
    expect(shimSafeArguments(['a%b'])).toBe(false)
    expect(shimSafeArguments(['a"b'])).toBe(false)
    expect(shimSafeArguments(['a\nb'])).toBe(false)
    // 带分隔符的是显式路径，不走垫片解析（仍由 planCommand 做路径检查）。
    expect(await resolveShimLaunch('C:/Program Files/nodejs/npm', ['test'])).toBeNull()
  })
})

describe('write_file argument errors', () => {
  it('names the keys it actually received', async () => {
    const root = await tempDir()
    // executePilotTool 对参数错误是抛错（loop 再把它转成工具错误），这里断言抛错文本。
    await expect(
      executePilotTool(
        WRITE_FILE,
        { path: 'a.md', _raw: '{"path":"a.md","content":"hi"}' } as unknown as Record<string, unknown>,
        host(root),
        new AbortController().signal,
      ),
    ).rejects.toThrow(/_raw.*expected \{"path": string, "content": string\}/s)
  })

  it('still writes when content is a string', async () => {
    const root = await tempDir()
    const result = await executePilotTool(
      WRITE_FILE,
      { path: 'b.txt', content: 'ok' },
      host(root),
      new AbortController().signal,
    )
    expect(result.ok).toBe(true)
  })
})

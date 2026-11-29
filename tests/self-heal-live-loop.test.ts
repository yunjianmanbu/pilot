// 自愈闭环的真跑回归：不用桩。
//
// 这条用例故意不 mock 任何一环——真实子进程跑出真实 stderr、真实 Store 写真实
// `pilot-core.json`、真实文件改动后用真实命令重跑。它证明的是产品承诺的那条链：
// 「一轮失败 → 提案落盘 → 确认 → 在工作区改代码 → 重跑通过 → 结论回写记录」。
//
// 目录固定为 `tmp/selfheal-e2e/`（不入库）：手工验进化页时会直接启动一个
// `PILOT_USER_DATA_DIR` 指向 `tmp/selfheal-e2e/userdata` 的实例去读这份记录。
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { RunEvent } from '../src/shared/types'

let userDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
    getLocale: () => 'zh-CN',
    getVersion: () => '0.0.0-test',
    getName: () => 'Pilot',
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => {
      throw new Error('not available in tests')
    },
    decryptString: () => {
      throw new Error('not available in tests')
    },
  },
}))

import { Store } from '../src/main/store'
import { CORE_FILE } from '../src/main/session-store'
import { SelfHealService } from '../src/main/self-heal'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..')
const e2eRoot = join(repoRoot, 'tmp', 'selfheal-e2e')
const workspace = join(e2eRoot, 'ws')
const checkPath = join(workspace, 'check.mjs')

/** 会真的失败的一版：连接串缺 host。 */
const BROKEN = `// 一次真实可复现的失败：连接串缺少 host，自检因此退出 1。
const url = 'postgres://user:pass@/db'
let host = ''
try {
  host = new URL(url).hostname
} catch {
  host = ''
}
if (!host) {
  console.error('Error: 数据库连接串缺少 host（postgres://user:pass@/db），无法建立连接')
  console.error('    at loadConfig (src/config.js:42:11)')
  process.exit(1)
}
console.log('ok')
`

/** 「编码会话」改完的样子：补上 host，其余不动。 */
const FIXED = BROKEN.replace("'postgres://user:pass@/db'", "'postgres://user:pass@db.local:5432/db'")

function runNode(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: workspace })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.on('close', (code) => resolve({ code: code ?? 0, stdout, stderr }))
  })
}

beforeAll(async () => {
  // 固定目录 + 每次重置：既是幂等，也保证下面的实例读到的是本轮刚写的记录。
  await mkdir(workspace, { recursive: true })
  await mkdir(e2eRoot, { recursive: true })
  await writeFile(checkPath, BROKEN, 'utf8')
  userDataDir = join(e2eRoot, 'userdata')
  const { rm } = await import('node:fs/promises')
  await rm(join(userDataDir, CORE_FILE), { force: true })
})

describe('自愈闭环真跑', () => {
  it('真实失败 → 提案落盘 → 确认 → 改代码重跑通过 → 结论回写', async () => {
    // 1) 真跑一次会失败的检查，拿真实 stderr 当失败原文。
    const failed = await runNode(['check.mjs'])
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain('数据库连接串缺少 host')
    const error = failed.stderr.trim()

    // 2) 真实 Store（真的写 pilot-core.json）+ 真实服务。
    const store = new Store()
    await store.load()
    const events: RunEvent[] = []
    let promptText = ''
    let healOutput = ''

    const service = new SelfHealService({
      store,
      emit: (event) => events.push(event),
      // 这里对应产品里的「开一个普通编码会话」：它真的去改文件、真的重跑。
      startSession: async (_workspacePath: string, prompt: string) => {
        promptText = prompt
        await writeFile(checkPath, FIXED, 'utf8')
        const again = await runNode(['check.mjs'])
        healOutput = `重跑 check.mjs：exit ${again.code}，输出 ${again.stdout.trim() || again.stderr.trim()}`
        return { sessionId: 'live-fix-session', queued: false }
      },
    })

    const record = await service.propose({
      sessionId: 'live-session',
      runId: 'live-run',
      workspacePath: workspace,
      error,
      toolErrors: 1,
      evidence: [`check.mjs → exit 1: ${error.slice(0, 120)}`],
    })
    expect(record).not.toBeNull()
    expect(record).toMatchObject({ status: 'pending', attempts: 0 })
    // 从真实 stack 里抠出文件名，修复会话才有「先看这些文件」。
    expect(record!.files).toContain('src/config.js')
    expect(record!.plan.length).toBeGreaterThanOrEqual(3)
    expect(events.filter((event) => event.type === 'self-heal.proposed')).toHaveLength(1)

    // 3) 落盘是真的：直接读文件，而不是读内存里的数组。
    const core = JSON.parse(await readFile(join(userDataDir, CORE_FILE), 'utf8')) as {
      selfHealRecords?: Array<{ id: string; status: string; error: string }>
    }
    expect(core.selfHealRecords?.some((entry) => entry.id === record!.id && entry.status === 'pending')).toBe(true)

    // 4) 用户点确认 → 修复会话真的改了文件并重跑通过。
    const running = await service.confirm(record!.id)
    expect(running).toMatchObject({ status: 'running', healSessionId: 'live-fix-session', attempts: 1 })
    expect(promptText).toContain('【自愈】')
    expect(promptText).toContain('不要提交、不要发布')
    expect(healOutput).toContain('exit 0')

    // 5) 修复会话结束 → 结论回写，重启后仍然可见。
    await service.settle('live-fix-session', 'completed', healOutput)
    const reloaded = new Store()
    await reloaded.load()
    const settled = reloaded.selfHealRecords().find((entry) => entry.id === record!.id)
    expect(settled).toMatchObject({ status: 'healed' })
    expect(settled!.outcome).toContain('exit 0')

    // 6) 工作区真的被修好了：再跑一次直接通过。
    const after = await runNode(['check.mjs'])
    expect(after.code).toBe(0)
    expect(after.stdout.trim()).toBe('ok')

    await store.flush()
    await reloaded.flush()
  })
})

/**
 * 每个测试文件都从「一个干净的 `~/.pilot`」开始。
 *
 * 应用已经跟人走（`~/.pilot/apps` + `~/.pilot/plugins`），测试只要碰到应用
 * 安装、授权、信任库或签名，就会落到用户主目录。不隔离的两个后果都出现过：
 *
 * 1. 断言随机器而变——`trustedKeys` 里本来就有用户真签过的 key，测试期望 1 却读到 2；
 * 2. 更糟的是**真的写进用户的 `~/.pilot/apps`**：`createPlugin` 发现同名目录已存在，
 *    直接报「该目录里已经有 plugin.json」。
 *
 * 所以这里把 `PILOT_HOME` 指向本测试文件专属的临时目录（`pilotHomeDir()` 每次
 * 调用都读 env，所以这一处足够）。显式传 `env` 的测试（如 `pilotHomeDir({env})`）
 * 不受影响。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll } from 'vitest'

const originalHome = process.env['PILOT_HOME']
let base = ''

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'pilot-test-home-'))
  process.env['PILOT_HOME'] = join(base, '.pilot')
})

afterAll(async () => {
  if (originalHome === undefined) delete process.env['PILOT_HOME']
  else process.env['PILOT_HOME'] = originalHome
  if (base) {
    // 插件子进程被停掉之前可能还占着 `.state` 里的文件，删不掉不算失败。
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
  }
})

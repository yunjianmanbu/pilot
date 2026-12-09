import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// pilot/pilot/tests -> 仓库根
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const SCRIPT = join(REPO_ROOT, 'pilot/scripts/proto-contract.mjs')

/**
 * 原型契约闸的三道闸都是「找不出问题就报 PASS」，所以判据写宽了在真项目上看起来
 * 也只是「全过了」——两侧一样安静，人分不出来。脚本自带 --self-test 造一个最小项目，
 * 里面故意含 1 条只打日志的写接口 + 2 条后端不存在的前端调用 + 2 条合规项，
 * 期望退出码正好 6（2|4）。这里把它挂进 pnpm test，防止下一次改判据悄悄放宽。
 *
 * 实际拦下过的缺陷：isDemoController 按目录名 demo 过滤示例控制器，把包名叫 demo
 * 的项目整个静默跳过（G3 扫到 0 条）；以及剥查询串时把路径参数 {id} 当成数组写法，
 * 反而造出假断链。
 */
describe('原型契约闸判据自检', () => {
  it('仍能抓到真缺口，且不误报合规项', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--self-test'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 120_000,
    })
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    // 失败时把子进程输出带进断言消息，否则只知道「判据失效」却看不出是哪一条
    expect(r.status, out.slice(-1200)).toBe(0)
    expect(out).toContain('判据仍能抓到真缺口')
  })
})

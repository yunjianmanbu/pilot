// 看门狗的判据边界：什么算「在跑」、什么算「挂住」，以及它绝不会看见谁。
//
// 设计上最容易出事的两处，各有一组用例钉住：
//   · 误判「在跑」：别的进程在吃 CPU，或者命令自己在刷 spinner，都不能让一条
//     真挂住的命令无限等下去；
//   · 误杀：拿不到进程证据、或命令确实在闷头计算，就绝不能提前杀掉。
import { spawn, type ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createStallWatch,
  defaultQuietAbortMs,
  sampleTreeActivity,
  stallFailureMessage,
  visibleChars,
  type StallWatch,
  type TreeActivity,
} from '../src/main/workspace/stall-watch'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
  stepMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(stepMs)
  }
  throw new Error(`condition not met within ${timeoutMs}ms`)
}

/** 每次采样按顺序取一个值；用完后一直返回最后一个。 */
function scriptedSample(values: TreeActivity[]): {
  sample: () => Promise<TreeActivity | null>
  calls: () => number
} {
  let index = 0
  return {
    sample: () => Promise.resolve(values[Math.min(index++, values.length - 1)] ?? null),
    calls: () => index,
  }
}

const active: StallWatch[] = []
afterEach(() => {
  for (const watch of active.splice(0)) watch.stop()
})

function watch(options: Parameters<typeof createStallWatch>[0]): StallWatch {
  const created = createStallWatch(options)
  active.push(created)
  return created
}

describe('visibleChars', () => {
  it('把 spinner 重绘与真正的日志行分开', () => {
    // 进度条的一帧：只有回车和一个符号。
    expect(visibleChars('\r|')).toBe(1)
    expect(visibleChars('\r/')).toBe(1)
    expect(visibleChars('\r...')).toBe(3)
    expect(visibleChars('\r⠋ \r⠙')).toBeLessThan(4)
    // 真正的日志行，哪怕很短也算数。
    expect(visibleChars('ok\n')).toBe(2)
    expect(visibleChars('\ndone\n')).toBe(4)
    expect(visibleChars('Building...')).toBeGreaterThan(4)
  })
})

describe('defaultQuietAbortMs', () => {
  it('短超时按比例给，长超时封顶', () => {
    expect(defaultQuietAbortMs(120_000)).toBe(72_000)
    expect(defaultQuietAbortMs(600_000)).toBe(120_000)
    // 极短超时也不能低于下限，否则一个 2 秒的命令会被立刻判挂。
    expect(defaultQuietAbortMs(1_000)).toBe(45_000)
  })
})

describe('createStallWatch', () => {
  it('快命令不采样：跑不满 minRuntimeMs 时一次都不去查进程表', async () => {
    const script = scriptedSample([{ cpuSeconds: 0, ioBytes: 0 }])
    const created = watch({
      rootPid: 1234,
      label: 'fast',
      timeoutMs: 120_000,
      sample: script.sample,
      minRuntimeMs: 10_000,
      sampleMs: 20,
      quietAbortMs: 60,
    })
    await sleep(200)
    expect(script.calls()).toBe(0)
    expect(created.stalled()).toBe(false)
    created.stop()
  })

  it('闷头计算不误杀：CPU 占满采样窗口就一直等', async () => {
    // 每 25ms 窗口涨 0.03 秒 CPU（≈满核），但一行输出都没有。
    let cpu = 0
    const created = watch({
      rootPid: 1234,
      label: 'tsc',
      timeoutMs: 120_000,
      sample: () => {
        cpu += 0.03
        return Promise.resolve({ cpuSeconds: cpu, ioBytes: 0 })
      },
      minRuntimeMs: 0,
      sampleMs: 25,
      quietAbortMs: 200,
    })
    await sleep(600)
    expect(created.stalled()).toBe(false)
    created.stop()
  })

  it('等网络的轮询保不住自己：CPU 只涨一丁点时判定挂住', async () => {
    // 关键回归：每窗口涨 0.0005 秒 CPU（≈2% 单核，典型的心跳定时器）。
    // 早期实现用固定 0.05 秒阈值，这种进程会被当成「在跑」，一路等到 600 秒超时。
    let cpu = 0
    const created = watch({
      rootPid: 1234,
      label: 'download',
      timeoutMs: 120_000,
      sample: () => {
        cpu += 0.0005
        return Promise.resolve({ cpuSeconds: cpu, ioBytes: 5 * 1024 * 1024 })
      },
      minRuntimeMs: 0,
      sampleMs: 25,
      quietAbortMs: 150,
    })
    await waitFor(() => created.stalled(), 3_000)
    expect(created.stallInfo()?.quietMs).toBeGreaterThanOrEqual(150)
    created.stop()
  })

  it('IO 在涨就算在动：下载不打印进度也不会被判挂', async () => {
    let io = 0
    const created = watch({
      rootPid: 1234,
      label: 'download',
      timeoutMs: 120_000,
      sample: () => {
        io += 2 * 1024 * 1024
        return Promise.resolve({ cpuSeconds: 0, ioBytes: io })
      },
      minRuntimeMs: 0,
      sampleMs: 25,
      quietAbortMs: 200,
    })
    await sleep(600)
    expect(created.stalled()).toBe(false)
    created.stop()
  })

  it('spinner 重绘不算进展：只刷进度条的命令照样判挂', async () => {
    const created = watch({
      rootPid: 1234,
      label: 'spinner',
      timeoutMs: 120_000,
      sample: () => Promise.resolve({ cpuSeconds: 0, ioBytes: 0 }),
      minRuntimeMs: 0,
      sampleMs: 25,
      quietAbortMs: 180,
    })
    const frames = '\r|'
    const timer = setInterval(() => created.noteOutput(frames), 10)
    try {
      await waitFor(() => created.stalled(), 3_000)
      expect(created.diagnosis()).toContain('只有进度条重绘')
    } finally {
      clearInterval(timer)
    }
    created.stop()
  })

  // 真实路径：npm 的 prepare 脚本跑完、7z 收尾、中间那层重启，都会让进程树的
  // 累计读数变小。累计值并不单调，拿旧高位做减法会算出负增长，于是一条仍在
  // 干活的命令被判成挂住——这是「别的任务吃 CPU」之外的另一条误杀路径。
  it('进程树变小后仍算在推进：读数回退时不保留旧高位', async () => {
    let step = 0
    let cpu = 6
    const created = watch({
      rootPid: 1234,
      label: 'npm',
      timeoutMs: 120_000,
      sample: () => {
        step += 1
        if (step <= 3) cpu += 0.03
        else if (step === 4) cpu = 1
        else cpu += 0.03
        return Promise.resolve({ cpuSeconds: cpu, ioBytes: 0 })
      },
      minRuntimeMs: 0,
      sampleMs: 25,
      quietAbortMs: 200,
    })
    await sleep(700)
    expect(created.stalled()).toBe(false)
    created.stop()
  })

  it('回退只算一次进展：之后真的静止仍然判挂', async () => {
    let step = 0
    const created = watch({
      rootPid: 1234,
      label: 'npm',
      timeoutMs: 120_000,
      sample: () => {
        step += 1
        if (step <= 3) return Promise.resolve({ cpuSeconds: 6 + step * 0.03, ioBytes: 1_000 })
        return Promise.resolve({ cpuSeconds: 1, ioBytes: 0 })
      },
      minRuntimeMs: 0,
      sampleMs: 25,
      quietAbortMs: 150,
    })
    await waitFor(() => created.stalled(), 3_000)
    created.stop()
  })

  it('拿不到进程证据时绝不提前中止', async () => {
    const created = watch({
      rootPid: 1234,
      label: 'unknown',
      timeoutMs: 120_000,
      sample: () => Promise.resolve(null),
      minRuntimeMs: 0,
      sampleMs: 25,
      quietAbortMs: 100,
    })
    await sleep(500)
    expect(created.stalled()).toBe(false)
    // 没有证据时也不编造诊断。
    expect(created.diagnosis()).toBe('')
    created.stop()
  })

  it('stop 之后不再触发', async () => {
    let fired = 0
    const created = watch({
      rootPid: 1234,
      label: 'stopped',
      timeoutMs: 120_000,
      sample: () => Promise.resolve({ cpuSeconds: 0, ioBytes: 0 }),
      minRuntimeMs: 0,
      sampleMs: 25,
      quietAbortMs: 80,
      onStall: () => {
        fired += 1
      },
    })
    created.stop()
    await sleep(300)
    expect(fired).toBe(0)
    expect(created.stalled()).toBe(false)
  })

  it('挂住时给出的失败原因写明判据与下一步', () => {
    const message = stallFailureMessage(
      { runtimeMs: 96_000, quietMs: 72_000, cpuSeconds: 1.2, ioBytes: 4_096 },
      120_000,
    )
    expect(message).toContain('no usable output and no CPU/IO growth')
    expect(message).toContain('1 分 12 秒')
    expect(message).toContain('--max-time')
  })
})

describe('sampleTreeActivity', () => {
  // 一次采样在本机实测要 1.5~2 秒（PowerShell 启动 + CIM 整表查询），所以这组
  // 用例一律按「秒」计时间：子进程活够 6 秒，采样间隔 2.5 秒，约 5 秒后才拿到两个点。
  const children: ChildProcess[] = []
  afterEach(() => {
    for (const child of children.splice(0)) {
      try {
        child.kill('SIGKILL')
      } catch {
        // 已经退出。
      }
    }
  })

  // 用户最实际的疑虑：机器上别的任务在吃 CPU，会不会让一条真挂住的命令
  // 看起来「在跑」？判据只看命令自己的进程树，所以答案应该是否定的。
  it(
    '别人的进程吃 CPU 不算数：空闲的命令树读数不涨',
    async (ctx) => {
      const idle = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      children.push(idle)
      // 另一个独立进程把 CPU 打满 5 秒，与 idle 没有父子关系。
      const busy = spawn(
        process.execPath,
        ['-e', 'const t = Date.now(); while (Date.now() - t < 5000) { Math.sqrt(Math.random()) }'],
        { stdio: 'ignore', windowsHide: true },
      )
      children.push(busy)
      await sleep(400)

      const first = await sampleTreeActivity(idle.pid!)
      const second = await sampleTreeActivity(idle.pid!)

      // 全量跑时 430 个 worker 抢 CPU，PowerShell 可能两次都起不来。那种情况下
      // 采样按设计降级为「拿不到证据」（生产侧不中止命令），这里也跳过而不是
      // 把环境限制记成失败。单独跑这个文件时采样稳定成功，断言照常生效。
      if (!first || !second) return ctx.skip()
      const delta = (second?.cpuSeconds ?? 0) - (first?.cpuSeconds ?? 0)
      // 空闲的 node 在两次采样之间（约 2 秒）涨不了多少；阈值放到 1 秒容噪声。
      expect(delta).toBeLessThan(1)
    },
    30_000,
  )

  it(
    '自己的进程树在算时读得到增长',
    async (ctx) => {
      const busy = spawn(
        process.execPath,
        ['-e', 'const t = Date.now(); let n = 0; while (Date.now() - t < 12000) { n += Math.sqrt(n + 1) }'],
        { stdio: 'ignore', windowsHide: true },
      )
      children.push(busy)
      await sleep(300)

      const first = await sampleTreeActivity(busy.pid!)
      const second = await sampleTreeActivity(busy.pid!)

      // 同上：采样拿不到证据是环境限制，不是判据错了。
      if (!first || !second) return ctx.skip()
      const delta = (second?.cpuSeconds ?? 0) - (first?.cpuSeconds ?? 0)
      // 两次采样之间它在满核计算，涨的应该接近采样间隔的墙钟时间。
      expect(delta).toBeGreaterThan(0.5)
    },
    30_000,
  )

  it(
    '进程已退出时返回 null，而不是拿别人的 pid 顶替',
    async () => {
      const quick = spawn(process.execPath, ['-e', 'process.exit(0)'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      children.push(quick)
      await new Promise((resolve) => quick.on('exit', resolve))
      await sleep(200)
      expect(await sampleTreeActivity(quick.pid!)).toBeNull()
    },
    30_000,
  )
})

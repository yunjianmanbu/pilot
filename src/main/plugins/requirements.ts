import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import type { PluginRequirementCheck } from '../../shared/types'
import type { PluginRequirement } from './manifest'

/**
 * 安装插件时顺带检查「这台电脑上到底有没有它要的东西」。
 *
 * 为什么由宿主做、而不是让插件自己报：
 * - 插件要能被调用就得先启用并授权，而用户是**装完才**去勾启用的；
 *   等到那时才发现 FunASR 没装好，插件已经"看起来装好了"。
 * - 插件自己的 `health` 只能看插件进程能看到的东西（网络、文件），
 *   看不到「镜像在不在」「命令在不在 PATH」，而这些恰恰是装错的第一步。
 *
 * 三类探针都是只读的短命令或无副作用连接，全部有超时，失败只记 `ok:false`
 * 并附一句可执行提示，绝不让安装本身失败。
 */

export type { PluginRequirementCheck }

/** 每条探针的上限；三条并行跑，最坏也就这么久。 */
const PROBE_TIMEOUT_MS = 4_000
/** 只留报错的开头，避免把 docker 的一屏输出塞进安装结果。 */
const OUTPUT_LIMIT = 400

export async function checkRequirements(
  requirements: PluginRequirement[],
): Promise<PluginRequirementCheck[]> {
  if (!requirements.length) return []
  return Promise.all(
    requirements.map(async (requirement) => {
      const { ok, detail } = await probe(requirement)
      return {
        kind: requirement.kind,
        target: requirement.target,
        label: requirement.label,
        hint: requirement.hint,
        ok,
        detail,
      }
    }),
  )
}

async function probe(requirement: PluginRequirement): Promise<{ ok: boolean; detail: string | null }> {
  try {
    if (requirement.kind === 'command') return await probeCommand(requirement.target)
    if (requirement.kind === 'dockerImage') return await probeDockerImage(requirement.target)
    return await probeTcp(requirement.target)
  } catch (error) {
    // 探针自身的意外（权限、ENOENT）不该变成"依赖齐全"，也不该抛出。
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

async function probeCommand(name: string): Promise<{ ok: boolean; detail: string | null }> {
  const finder = process.platform === 'win32' ? 'where' : 'which'
  const result = await runCommand(finder, [name])
  if (result.code === 0) return { ok: true, detail: null }
  if (result.code === null) return { ok: false, detail: `${name} 检查超时` }
  return { ok: false, detail: `PATH 里找不到 ${name}` }
}

async function probeDockerImage(image: string): Promise<{ ok: boolean; detail: string | null }> {
  const result = await runCommand('docker', ['image', 'inspect', image])
  if (result.code === 0) return { ok: true, detail: null }
  if (result.missing) return { ok: false, detail: '这台电脑上还没有 docker 命令' }
  if (result.code === null) return { ok: false, detail: 'docker 检查超时（Docker Desktop 可能没启动）' }
  return { ok: false, detail: `本机还没有这个镜像${result.output ? `：${result.output}` : ''}` }
}

async function probeTcp(target: string): Promise<{ ok: boolean; detail: string | null }> {
  const cut = target.lastIndexOf(':')
  const host = target.slice(0, cut)
  const port = Number(target.slice(cut + 1))
  return new Promise((resolve) => {
    let settled = false
    const socket = connect({ host, port })
    const finish = (ok: boolean, detail: string | null): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve({ ok, detail })
    }
    socket.setTimeout(PROBE_TIMEOUT_MS)
    socket.once('connect', () => finish(true, null))
    socket.once('timeout', () => finish(false, `${host}:${port} 在 ${PROBE_TIMEOUT_MS}ms 内没有响应`))
    socket.once('error', (error) => finish(false, describeSocketError(error, host, port)))
  })
}

function describeSocketError(error: Error, host: string, port: number): string {
  const code = (error as NodeJS.ErrnoException).code ?? ''
  if (code === 'ECONNREFUSED') return `${host}:${port} 没有程序在监听`
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `解析不到主机 ${host}`
  return error.message
}

interface CommandResult {
  /** 进程退出码；超时被我们杀掉时为 null。 */
  code: number | null
  /** 找不到可执行文件本身（例如没装 docker）。 */
  missing: boolean
  output: string
}

function runCommand(file: string, args: string[]): Promise<CommandResult> {
  return new Promise((resolve) => {
    let settled = false
    let child
    try {
      child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      resolve({ code: -1, missing: true, output: '' })
      return
    }
    let output = ''
    const collect = (chunk: Buffer): void => {
      if (output.length < OUTPUT_LIMIT) output += chunk.toString('utf8').slice(0, OUTPUT_LIMIT)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child?.kill()
      } catch {
        // 已经退出
      }
      resolve({ code: null, missing: false, output: output.trim() })
    }, PROBE_TIMEOUT_MS)
    timer.unref?.()
    child.once('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // spawn 的错误只有两种：没有这个可执行文件，或者没有权限。
      resolve({ code: -1, missing: true, output: '' })
    })
    child.once('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: code ?? -1, missing: false, output: output.trim() })
    })
  })
}

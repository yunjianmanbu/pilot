import { createServer } from 'node:net'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PLUGIN_MANIFEST_FILE, parsePluginManifest } from '../src/main/plugins/manifest'
import { checkRequirements } from '../src/main/plugins/requirements'
import { installPlugin } from '../src/main/plugins/studio'

/**
 * 依赖自检的三层：
 * 1. 清单解析：`requires` 只接受三类 kind，坏字段要在安装前就被拒；
 * 2. 探针本身：通/不通各一条，且失败必须带可读原因；
 * 3. 安装链路：installPlugin 的返回值里真的带上探测结果。
 */

const cleanups: string[] = []
const originalHome = process.env['PILOT_HOME']

afterEach(async () => {
  for (const dir of cleanups.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  if (originalHome === undefined) delete process.env['PILOT_HOME']
  else process.env['PILOT_HOME'] = originalHome
})

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `pilot-req-${label}-`))
  cleanups.push(dir)
  return dir
}

/** 最小可解析清单；`requires` 由各用例替换。 */
function manifestJson(requires: unknown): string {
  return JSON.stringify({
    id: 'req-demo',
    name: '依赖自检样例',
    version: 1,
    api: 1,
    runtime: 'node',
    entry: 'index.mjs',
    description: '只用于测试',
    permissions: [],
    routes: [{ method: 'GET', path: 'health', auth: 'required' }],
    requires,
  })
}

function parseRequires(requires: unknown) {
  return parsePluginManifest(JSON.parse(manifestJson(requires)), 'req-demo')
}

/** 占一个端口再放掉，得到一个确定没人监听的端口号。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

describe('清单里的 requires', () => {
  it('三类依赖都能声明，label 缺省用 target，hint 可空', () => {
    const manifest = parseRequires([
      { kind: 'command', target: 'docker' },
      { kind: 'dockerImage', target: 'registry.example.com/funasr:1.0' },
      { kind: 'tcp', target: '127.0.0.1:10095', label: '端口', hint: '起服务' },
    ])
    expect(manifest.requirements).toEqual([
      { kind: 'command', target: 'docker', label: 'docker', hint: null },
      {
        kind: 'dockerImage',
        target: 'registry.example.com/funasr:1.0',
        label: 'registry.example.com/funasr:1.0',
        hint: null,
      },
      { kind: 'tcp', target: '127.0.0.1:10095', label: '端口', hint: '起服务' },
    ])
  })

  it('没写 requires 时给空数组，不报错', () => {
    const manifest = parsePluginManifest(JSON.parse(manifestJson(undefined)), 'req-demo')
    expect(manifest.requirements).toEqual([])
  })

  it('未知 kind、非数组、tcp 缺端口都拒绝', () => {
    expect(() => parseRequires([{ kind: 'gpu', target: 'x' }])).toThrow(/kind must be one of/)
    expect(() => parseRequires({ kind: 'command' })).toThrow(/must be an array/)
    expect(() => parseRequires([{ kind: 'tcp', target: 'localhost' }])).toThrow(/127\.0\.0\.1:10095/)
  })

  it('超过上限拒绝，避免安装时跑一堆命令', () => {
    const many = Array.from({ length: 9 }, () => ({ kind: 'command', target: 'node' }))
    expect(() => parseRequires(many)).toThrow(/more than/)
  })
})

describe('探针', () => {
  it('空清单直接返回空，不启动任何进程', async () => {
    await expect(checkRequirements([])).resolves.toEqual([])
  })

  it('command：PATH 里有的通过，没有的给出原因', async () => {
    const result = await checkRequirements(parseRequires([
      { kind: 'command', target: 'node' },
      { kind: 'command', target: 'pilot-definitely-not-installed' },
    ]).requirements)
    expect(result[0]).toMatchObject({ ok: true, detail: null })
    expect(result[1]?.ok).toBe(false)
    expect(result[1]?.detail).toMatch(/找不到/)
  }, 20_000)

  it('tcp：没人监听的端口失败并说明原因', async () => {
    const port = await freePort()
    const [check] = await checkRequirements(
      parseRequires([{ kind: 'tcp', target: `127.0.0.1:${port}` }]).requirements,
    )
    expect(check?.ok).toBe(false)
    expect(check?.detail).toMatch(/没有程序在监听|没有响应/)
  })

  it('tcp：有服务在听时通过', async () => {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    try {
      const [check] = await checkRequirements(
        parseRequires([{ kind: 'tcp', target: `127.0.0.1:${port}` }]).requirements,
      )
      expect(check).toMatchObject({ ok: true, detail: null })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('dockerImage：镜像不存在时失败，且每条的 label/hint 原样带回', async () => {
    const [check] = await checkRequirements(
      parseRequires([
        {
          kind: 'dockerImage',
          target: 'pilot.invalid/never-built:0',
          label: '示例镜像',
          hint: 'docker pull pilot.invalid/never-built:0',
        },
      ]).requirements,
    )
    expect(check?.ok).toBe(false)
    expect(check?.label).toBe('示例镜像')
    expect(check?.hint).toBe('docker pull pilot.invalid/never-built:0')
    expect(check?.detail).toBeTruthy()
  }, 20_000)
})

describe('安装链路', () => {
  it('installPlugin 的返回值带上依赖自检结果', async () => {
    const home = await tempDir('home')
    process.env['PILOT_HOME'] = join(home, '.pilot')
    await mkdir(process.env['PILOT_HOME'] as string, { recursive: true })
    const source = await tempDir('src')
    await writeFile(join(source, PLUGIN_MANIFEST_FILE), manifestJson([
      { kind: 'command', target: 'node' },
      { kind: 'command', target: 'pilot-definitely-not-installed', label: '假依赖', hint: '装它' },
    ]), 'utf8')
    await writeFile(
      join(source, 'index.mjs'),
      'process.stdin.on("data", () => {})\n',
      'utf8',
    )
    const workspace = await tempDir('ws')

    const result = await installPlugin({ workspace, sourceDir: source })

    expect(result.id).toBe('req-demo')
    expect(result.requires).toHaveLength(2)
    expect(result.requires?.[0]).toMatchObject({ target: 'node', ok: true })
    expect(result.requires?.[1]).toMatchObject({ label: '假依赖', hint: '装它', ok: false })
  }, 30_000)
})

// 应用从「挂在工作区下」搬到「跟着人走」的一次性迁移。
//
// 判据是 AGENTS.md 第 8 条：既要证明真的写进盘（读磁盘字节），也要证明
// 再调用一次 / 重新读盘后仍然是同一份结果（幂等，不回退用户改过的内容）。
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { adoptWorkspaceApps } from '../src/main/pilot-home'

let root = ''
let home = ''
let workspace = ''

async function writeApp(dir: string, id: string, marker = 'v1'): Promise<void> {
  const app = join(dir, '.pilot', 'apps', id)
  await mkdir(app, { recursive: true })
  await writeFile(join(app, 'app.json'), JSON.stringify({ id, name: id, type: 'mini', icon: '📒' }), 'utf8')
  await writeFile(join(app, 'index.mjs'), `export const marker = '${marker}'\n`, 'utf8')
  await writeFile(join(app, 'plugin.json'), JSON.stringify({ id, name: id, version: '1.0.0' }), 'utf8')
}

async function writeGrants(dir: string, grants: Record<string, unknown>): Promise<void> {
  const file = join(dir, '.pilot', 'plugins', 'grants.json')
  await mkdir(join(dir, '.pilot', 'plugins'), { recursive: true })
  await writeFile(file, JSON.stringify(grants, null, 2), 'utf8')
}

beforeEach(async () => {
  root = join(tmpdir(), `pilot-apps-migration-${process.pid}-${Date.now()}`)
  home = join(root, 'home', '.pilot')
  workspace = join(root, 'workspace')
  await mkdir(home, { recursive: true })
  await mkdir(workspace, { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('adoptWorkspaceApps', () => {
  it('把工作区的应用与授权复制到用户主目录，并真的落盘', async () => {
    await writeApp(workspace, 'demo')
    await writeGrants(workspace, { demo: { enabled: true, permissions: ['app:read'] } })

    const result = await adoptWorkspaceApps({ workspaceRoots: [workspace], homeDir: home })
    expect(result.apps).toEqual(['demo'])
    expect(result.grants).toEqual(['demo'])

    // 读磁盘字节，而不是只看返回值。
    const app = JSON.parse(await readFile(join(home, 'apps', 'demo', 'app.json'), 'utf8'))
    expect(app.id).toBe('demo')
    const code = await readFile(join(home, 'apps', 'demo', 'index.mjs'), 'utf8')
    expect(code).toContain("v1")
    const grants = JSON.parse(await readFile(join(home, 'plugins', 'grants.json'), 'utf8'))
    expect(grants.demo).toEqual({ enabled: true, permissions: ['app:read'] })
  })

  it('再跑一次是幂等的，且不覆盖新位置已经改过的版本', async () => {
    await writeApp(workspace, 'demo')
    await writeGrants(workspace, { demo: { enabled: true, permissions: ['app:read'] } })
    await adoptWorkspaceApps({ workspaceRoots: [workspace], homeDir: home })

    // 用户在全局那一份里改了代码、加了权限。
    await writeFile(join(home, 'apps', 'demo', 'index.mjs'), "export const marker = 'v2'\n", 'utf8')
    await writeFile(
      join(home, 'plugins', 'grants.json'),
      JSON.stringify({ demo: { enabled: false, permissions: ['app:read', 'app:write'] } }),
      'utf8',
    )

    const again = await adoptWorkspaceApps({ workspaceRoots: [workspace], homeDir: home })
    expect(again).toEqual({ apps: [], grants: [] })
    expect(await readFile(join(home, 'apps', 'demo', 'index.mjs'), 'utf8')).toContain("v2")
    const grants = JSON.parse(await readFile(join(home, 'plugins', 'grants.json'), 'utf8'))
    expect(grants.demo.enabled).toBe(false)
    expect(grants.demo.permissions).toEqual(['app:read', 'app:write'])
  })

  it('多个工作区里有同名应用时只搬第一份，授权合并进同一份文件', async () => {
    const second = join(root, 'workspace-2')
    await mkdir(second, { recursive: true })
    await writeApp(workspace, 'alpha')
    await writeGrants(workspace, { alpha: { enabled: true, permissions: [] } })
    await writeApp(second, 'alpha', 'other')
    await writeApp(second, 'beta')
    await writeGrants(second, { beta: { enabled: true, permissions: ['app:read'] } })

    const result = await adoptWorkspaceApps({ workspaceRoots: [workspace, second], homeDir: home })
    expect(result.apps.sort()).toEqual(['alpha', 'beta'])
    expect(result.grants.sort()).toEqual(['alpha', 'beta'])
    // 第一份胜出，第二份没盖掉它。
    expect(await readFile(join(home, 'apps', 'alpha', 'index.mjs'), 'utf8')).toContain("v1")
    const grants = JSON.parse(await readFile(join(home, 'plugins', 'grants.json'), 'utf8'))
    expect(Object.keys(grants).sort()).toEqual(['alpha', 'beta'])
  })

  it('工作区没有应用目录时什么都不做', async () => {
    const result = await adoptWorkspaceApps({ workspaceRoots: [workspace], homeDir: home })
    expect(result).toEqual({ apps: [], grants: [] })
  })
})

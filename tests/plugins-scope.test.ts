import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SkillsService } from '../src/main/agent/skills'
import { pilotAppsRoot, pilotHomeDir, pilotPluginsRoot, userSkillsRoot } from '../src/main/pilot-home'
import { pluginOverview, pluginsRoot } from '../src/main/plugins/studio'
import { resetSharedPluginHosts } from '../src/main/plugins/shared'

/**
 * 插件只有全局一层，技能仍是两层（全局 + 项目专属）。
 *
 * 这条边界一旦松动，表现是「换个工作区插件就不见了」或「一处技能改两遍」，
 * 两者都不会报错，只会在用户那里表现为数据丢失。所以这里同时钉住：
 * 插件装进 `~/.pilot/plugins`、工作区里不出现 `.pilot/plugins`、
 * 全局技能与项目技能都能被同一个 `SkillsService` 读到且带各自的 scope。
 */

const cleanups: string[] = []
const bundleRoot = join(__dirname, '..', 'builtin-plugins')

afterEach(async () => {
  await resetSharedPluginHosts()
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }).catch(() => undefined)
  }
  const installed = pilotPluginsRoot()
  if (installed) {
    await rm(installed, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }).catch(() => undefined)
  }
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(dir)
  return dir
}

async function writeSkill(root: string, name: string, description: string): Promise<void> {
  await mkdir(join(root, name), { recursive: true })
  await writeFile(
    join(root, name, 'SKILL.md'),
    ['---', `name: ${name}`, `description: ${description}`, '---', '', `# ${name}`, ''].join('\n'),
    'utf8',
  )
}

describe('插件只有全局一层', () => {
  it('installs into the user home and leaves the workspace untouched', async () => {
    const workspace = await tempDir('pilot-scope-ws-')
    const { installBuiltinPlugin } = await import('../src/main/plugins/studio')
    const result = await installBuiltinPlugin(workspace, 'worklog', { roots: [bundleRoot] })

    // 落在 `~/.pilot/plugins/worklog`，而不是 `<workspace>/.pilot/plugins/worklog`。
    expect(pluginsRoot(workspace)).toBe(pilotPluginsRoot())
    expect(result.dir).toBe(join(pilotPluginsRoot(), 'worklog'))
    expect(existsSync(join(result.dir, 'plugin.json'))).toBe(true)
    expect(existsSync(join(workspace, '.pilot', 'plugins'))).toBe(false)

    // 冷启动等价：重新读一遍磁盘上的清单，插件仍在且属于全局。
    const view = await pluginOverview(workspace)
    expect(view.plugins.map((plugin) => plugin.id)).toContain('worklog')
    expect(JSON.parse(await readFile(join(pilotPluginsRoot(), 'worklog', 'plugin.json'), 'utf8')).id).toBe(
      'worklog',
    )
  })

  it('brings the workspace signing key along so a migrated plugin stays trusted', async () => {
    const workspace = await tempDir('pilot-scope-trust-')
    const { generateKeyPairSync } = await import('node:crypto')
    const { keyIdForPublicKey } = await import('../src/main/plugins/integrity')
    const { adoptWorkspacePlugins } = await import('../src/main/pilot-home')

    // 旧工作区用一把本机密钥签的插件，全局信任库里是另一把（它自己生成过的）。
    const legacyKey = String(generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }))
    const globalKey = String(generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }))
    await mkdir(join(workspace, '.pilot', 'plugins'), { recursive: true })
    await writeFile(
      join(workspace, '.pilot', 'plugins', 'trusted-keys.json'),
      JSON.stringify({
        keys: [{ keyId: keyIdForPublicKey(legacyKey), publicKey: legacyKey, label: '工作区本机签名', addedAt: '2026-12-03T00:00:00.000Z' }],
      }),
      'utf8',
    )
    await mkdir(pilotPluginsRoot(), { recursive: true })
    await writeFile(
      join(pilotPluginsRoot(), 'trusted-keys.json'),
      JSON.stringify({
        keys: [{ keyId: keyIdForPublicKey(globalKey), publicKey: globalKey, label: '全局本机签名', addedAt: '2026-12-04T00:00:00.000Z' }],
      }),
      'utf8',
    )

    const adopted = await adoptWorkspacePlugins({ workspaceRoots: [workspace], homeDir: pilotHomeDir() })

    const store = JSON.parse(await readFile(join(pilotPluginsRoot(), 'trusted-keys.json'), 'utf8')) as {
      keys: { keyId: string; label?: string }[]
    }
    const ids = store.keys.map((key) => key.keyId)
    // 旧工作区那把必须补进来，否则搬过去的插件会变成「签名未信任」。
    expect(ids).toContain(keyIdForPublicKey(legacyKey))
    // 全局原有的那把不能被覆盖掉。
    expect(ids).toContain(keyIdForPublicKey(globalKey))
    expect(adopted.keys).toEqual([keyIdForPublicKey(legacyKey)])

    // 再跑一次不重复堆叠：keyId 是稳定的，合并幂等。
    const again = await adoptWorkspacePlugins({ workspaceRoots: [workspace], homeDir: pilotHomeDir() })
    expect(again.keys).toEqual([])
    const reread = JSON.parse(await readFile(join(pilotPluginsRoot(), 'trusted-keys.json'), 'utf8')) as { keys: unknown[] }
    expect(reread.keys).toHaveLength(2)
  })

  it('shows the same installed plugin from any workspace', async () => {
    const first = await tempDir('pilot-scope-a-')
    const second = await tempDir('pilot-scope-b-')
    const { installBuiltinPlugin } = await import('../src/main/plugins/studio')
    await installBuiltinPlugin(first, 'worklog', { roots: [bundleRoot] })

    const fromSecond = await pluginOverview(second)
    expect(fromSecond.plugins.map((plugin) => plugin.id)).toContain('worklog')
    expect(existsSync(join(second, '.pilot', 'plugins'))).toBe(false)
  })
})

describe('旧工作区插件迁移到全局', () => {
  it('copies .state even when the plugin code lives elsewhere', async () => {
    const workspace = await tempDir('pilot-scope-adopt-')
    const stateDir = join(workspace, '.pilot', 'plugins', '.state', 'worklog')
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'entries.jsonl'), '{"at":1}\n', 'utf8')

    const { adoptWorkspacePlugins } = await import('../src/main/pilot-home')
    const adopted = await adoptWorkspacePlugins({ workspaceRoots: [workspace], homeDir: pilotHomeDir() })

    // 只留了数据的插件（代码已经删了或装在别处）也要把台账带过去，
    // 否则升级后会表现成「记账数据不见了」。
    expect(adopted.states).toContain('worklog')
    expect(await readFile(join(pilotPluginsRoot(), '.state', 'worklog', 'entries.jsonl'), 'utf8')).toBe('{"at":1}\n')
  })

  it('brings an app\'s data even though it lived under plugins/.state', async () => {
    const workspace = await tempDir('pilot-scope-app-')
    await mkdir(join(workspace, '.pilot', 'apps', 'ledger'), { recursive: true })
    await writeFile(join(workspace, '.pilot', 'apps', 'ledger', 'app.json'), '{}', 'utf8')
    await mkdir(join(workspace, '.pilot', 'plugins', '.state', 'ledger'), { recursive: true })
    await writeFile(join(workspace, '.pilot', 'plugins', '.state', 'ledger', 'app.db'), 'sqlite-bytes', 'utf8')

    const { adoptWorkspaceApps } = await import('../src/main/pilot-home')
    const adopted = await adoptWorkspaceApps({ workspaceRoots: [workspace], homeDir: pilotHomeDir() })

    expect(adopted.apps).toContain('ledger')
    expect(await readFile(join(pilotAppsRoot(), 'ledger', 'app.json'), 'utf8')).toBe('{}')
    expect(await readFile(join(pilotPluginsRoot(), '.state', 'ledger', 'app.db'), 'utf8')).toBe('sqlite-bytes')
  })
})

describe('技能仍是全局 + 工作区两层', () => {
  it('loads a global skill and a project skill side by side', async () => {
    const workspace = await tempDir('pilot-scope-skills-')
    const globalRoot = userSkillsRoot(pilotHomeDir())
    await writeSkill(globalRoot, 'global-skill', 'shared by every workspace')
    await writeSkill(join(workspace, '.pilot', 'skills'), 'project-skill', 'only this project')

    const skills = await new SkillsService(workspace, globalRoot).load()
    const byName = new Map(skills.map((skill) => [skill.name, skill.scope]))
    expect(byName.get('global-skill')).toBe('global')
    expect(byName.get('project-skill')).toBe('workspace')
  })

  it('lets a project skill override a global one with the same name', async () => {
    const workspace = await tempDir('pilot-scope-override-')
    const globalRoot = userSkillsRoot(pilotHomeDir())
    await writeSkill(globalRoot, 'release', 'global wording')
    await writeSkill(join(workspace, '.pilot', 'skills'), 'release', 'project wording')

    const skills = await new SkillsService(workspace, globalRoot).load()
    const release = skills.filter((skill) => skill.name === 'release')
    expect(release).toHaveLength(1)
    expect(release[0]?.scope).toBe('workspace')
    expect(release[0]?.description).toBe('project wording')
  })
})

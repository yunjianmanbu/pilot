import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  adoptWorkspacePlugins,
  ensurePilotHome,
  pilotHomeDir,
  userSkillsRoot,
} from '../src/main/pilot-home'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(dir)
  return dir
}

describe('pilotHomeDir', () => {
  it('puts the user layer under the OS home directory', () => {
    // 每个 OS 用户一份：路径来自各自的 home，所以同一台机器的另一个账户
    // 拿到的是他自己的目录，天然隔离。
    expect(pilotHomeDir({ home: '/home/alice', env: {} })).toBe(join('/home/alice', '.pilot'))
    // Windows 上 Electron 的 app.getPath('home') 就是 USERPROFILE。
    expect(pilotHomeDir({ home: 'C:\\Users\\alice', env: {} })).toBe(join('C:\\Users\\alice', '.pilot'))
  })

  it('falls back to the environment when the host passes no home', () => {
    expect(pilotHomeDir({ env: { USERPROFILE: 'C:\\Users\\bob' } })).toBe(join('C:\\Users\\bob', '.pilot'))
    expect(pilotHomeDir({ env: { HOME: '/home/carol' } })).toBe(join('/home/carol', '.pilot'))
  })

  it('lets PILOT_HOME override everything, for tests and side-by-side installs', () => {
    expect(
      pilotHomeDir({ home: '/home/alice', env: { PILOT_HOME: '/tmp/pilot-test-home' } }),
    ).toBe('/tmp/pilot-test-home')
    // 覆盖值优先于 home，但不能被空白串顶掉。
    expect(
      pilotHomeDir({ home: '/home/alice', env: { PILOT_HOME: '   ' } }),
    ).toBe(join('/home/alice', '.pilot'))
  })

  it('returns an empty string rather than a bare drive letter', () => {
    // 拿不到 home 时调用方退回 userData；绝不能拼出 `\\.pilot` 这种盘符根目录路径。
    expect(pilotHomeDir({ env: {} })).toBe('')
    expect(userSkillsRoot('')).toBe('')
  })
})

describe('adoptWorkspacePlugins', () => {
  async function seedPlugin(workspace: string): Promise<void> {
    await mkdir(join(workspace, '.pilot', 'plugins', 'worklog'), { recursive: true })
    await writeFile(
      join(workspace, '.pilot', 'plugins', 'worklog', 'plugin.json'),
      JSON.stringify({ id: 'worklog', name: '工作日志' }),
      'utf8',
    )
    await mkdir(join(workspace, '.pilot', 'plugins', '.state', 'worklog'), { recursive: true })
    await writeFile(
      join(workspace, '.pilot', 'plugins', '.state', 'worklog', 'entries.jsonl'),
      '{"at":"2026-01-01","text":"first"}\n',
      'utf8',
    )
    await writeFile(
      join(workspace, '.pilot', 'plugins', 'grants.json'),
      JSON.stringify({ worklog: { permissions: ['worklog:write'] } }),
      'utf8',
    )
  }

  it('moves the plugin, its grant and its business data to the user home', async () => {
    const workspace = await tempDir('pilot-ws-')
    const home = await tempDir('pilot-home-')
    await seedPlugin(workspace)

    const adopted = await adoptWorkspacePlugins({ workspaceRoots: [workspace], homeDir: home })
    expect(adopted.plugins).toEqual(['worklog'])
    expect(adopted.grants).toEqual(['worklog'])
    expect(adopted.states).toEqual(['worklog'])

    // 三处都得真的落到 `~/.pilot` 下，不只看返回值。
    expect(await readFile(join(home, 'plugins', 'worklog', 'plugin.json'), 'utf8')).toContain('worklog')
    expect(
      await readFile(join(home, 'plugins', '.state', 'worklog', 'entries.jsonl'), 'utf8'),
    ).toContain('first')
    const grants = JSON.parse(await readFile(join(home, 'plugins', 'grants.json'), 'utf8'))
    expect(grants.worklog.permissions).toEqual(['worklog:write'])

    // 只复制不移动：旧位置留着兜底。
    expect(await readFile(join(workspace, '.pilot', 'plugins', 'worklog', 'plugin.json'), 'utf8')).toContain(
      'worklog',
    )
  })

  it('fills business data into a state folder that already exists but is empty', async () => {
    // 老版本早就在 `~/.pilot/plugins/.state` 建过同名空目录；整目录跳过会让
    // 用户升级后「记账数据不见了」，所以必须按文件粒度补缺。
    const workspace = await tempDir('pilot-ws-')
    const home = await tempDir('pilot-home-')
    await seedPlugin(workspace)
    await mkdir(join(home, 'plugins', '.state', 'worklog'), { recursive: true })

    const adopted = await adoptWorkspacePlugins({ workspaceRoots: [workspace], homeDir: home })
    expect(adopted.states).toEqual(['worklog'])
    expect(
      await readFile(join(home, 'plugins', '.state', 'worklog', 'entries.jsonl'), 'utf8'),
    ).toContain('first')
  })

  it('never overwrites business data the user already wrote in the user home', async () => {
    const workspace = await tempDir('pilot-ws-')
    const home = await tempDir('pilot-home-')
    await seedPlugin(workspace)
    await mkdir(join(home, 'plugins', '.state', 'worklog'), { recursive: true })
    await writeFile(
      join(home, 'plugins', '.state', 'worklog', 'entries.jsonl'),
      '{"at":"2026-02-02","text":"current"}\n',
      'utf8',
    )

    await adoptWorkspacePlugins({ workspaceRoots: [workspace], homeDir: home })
    expect(
      await readFile(join(home, 'plugins', '.state', 'worklog', 'entries.jsonl'), 'utf8'),
    ).toContain('current')
  })

  it('copies nothing on the second launch', async () => {
    const workspace = await tempDir('pilot-ws-')
    const home = await tempDir('pilot-home-')
    await seedPlugin(workspace)

    await adoptWorkspacePlugins({ workspaceRoots: [workspace], homeDir: home })
    const again = await adoptWorkspacePlugins({ workspaceRoots: [workspace], homeDir: home })
    expect(again).toEqual({ plugins: [], grants: [], states: [], keys: [] })
  })
})

describe('ensurePilotHome', () => {
  it('copies the old userData files that belong to the person, not the install', async () => {
    const userData = await tempDir('pilot-userdata-')
    const home = await tempDir('pilot-home-')
    await writeFile(join(userData, 'memory.json'), '{"schema":1,"entries":[]}', 'utf8')
    await writeFile(join(userData, 'user-profile.json'), '{"identity":{}}', 'utf8')
    await writeFile(join(userData, 'PILOT.md'), '# global\n', 'utf8')
    await mkdir(join(userData, 'skills', 'my-skill'), { recursive: true })
    await writeFile(join(userData, 'skills', 'my-skill', 'SKILL.md'), '---\nname: my-skill\n---\n', 'utf8')
    // 会话与缓存跟着这台机器走，不该被搬。
    await writeFile(join(userData, 'core.json'), '{}', 'utf8')
    await mkdir(join(userData, 'Cache'), { recursive: true })

    const adopted = await ensurePilotHome({ userDataDir: userData, homeDir: home })
    expect(adopted.sort()).toEqual(['PILOT.md', 'memory.json', 'skills', 'user-profile.json'])

    expect(await readFile(join(home, 'memory.json'), 'utf8')).toContain('entries')
    expect(await readFile(join(home, 'skills', 'my-skill', 'SKILL.md'), 'utf8')).toContain('my-skill')
    // 旧文件留着兜底：迁移失败也不该让人一夜之间什么都没有。
    expect(await readFile(join(userData, 'memory.json'), 'utf8')).toContain('entries')
    // 不属于「人」的数据不搬。
    await expect(stat(join(home, 'core.json'))).rejects.toThrow()
    await expect(stat(join(home, 'Cache'))).rejects.toThrow()
  })

  it('never overwrites what already exists in the user home', async () => {
    const userData = await tempDir('pilot-userdata-')
    const home = await tempDir('pilot-home-')
    await writeFile(join(userData, 'memory.json'), '{"schema":1,"entries":["old"]}', 'utf8')
    await writeFile(join(home, 'memory.json'), '{"schema":1,"entries":["current"]}', 'utf8')

    expect(await ensurePilotHome({ userDataDir: userData, homeDir: home })).toEqual([])
    expect(await readFile(join(home, 'memory.json'), 'utf8')).toContain('current')
  })

  it('is idempotent, so every launch after the upgrade copies nothing', async () => {
    const userData = await tempDir('pilot-userdata-')
    const home = await tempDir('pilot-home-')
    await writeFile(join(userData, 'PILOT.md'), '# global\n', 'utf8')

    expect(await ensurePilotHome({ userDataDir: userData, homeDir: home })).toEqual(['PILOT.md'])
    expect(await ensurePilotHome({ userDataDir: userData, homeDir: home })).toEqual([])
    expect(await readFile(join(home, 'PILOT.md'), 'utf8')).toBe('# global\n')
  })

  it('does nothing without a resolved home, instead of writing to the filesystem root', async () => {
    const userData = await tempDir('pilot-userdata-')
    await writeFile(join(userData, 'memory.json'), '{}', 'utf8')
    expect(await ensurePilotHome({ userDataDir: userData, homeDir: '' })).toEqual([])
  })

  it('does not copy a directory onto itself when userData already is the home', async () => {
    const shared = await tempDir('pilot-shared-')
    await writeFile(join(shared, 'memory.json'), '{}', 'utf8')
    expect(await ensurePilotHome({ userDataDir: shared, homeDir: shared })).toEqual([])
  })
})

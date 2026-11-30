import { describe, expect, it } from 'vitest'
import {
  localizeChanges,
  localizeMain,
  localizeSessionTitle,
  localizeUpdateState,
} from '../src/main/localize'
import type { UpdateState } from '../src/shared/types'

describe('localizeMain', () => {
  it('leaves Chinese untouched for the Chinese UI', () => {
    expect(localizeMain('沙箱未启用。', 'zh-CN')).toBe('沙箱未启用。')
  })

  it('translates exact settings copy', () => {
    expect(localizeMain('沙箱未启用。', 'en')).toBe('Sandbox disabled.')
  })

  it('translates model catalog notes that carry a host or a status code', () => {
    expect(localizeMain('填入 API Key 后可以一键获取该厂商的最新模型名。', 'en')).toBe(
      "Add an API key to fetch this provider's current model names in one click.",
    )
    expect(localizeMain('没有可用密钥，先显示上次拉到的列表。', 'en')).toBe(
      'No usable key yet, so this is the list fetched last time.',
    )
    expect(localizeMain('先填写接口地址，再从下拉里选模型。', 'zh-CN')).toBe('先填写接口地址，再从下拉里选模型。')
    expect(localizeMain('连不上 api.deepseek.com（ECONNRESET），显示上次拉到的列表。', 'en')).toBe(
      'Cannot reach api.deepseek.com (ECONNRESET); showing the list fetched last time.',
    )
    expect(localizeMain('api.openai.com 拒绝了这把密钥（401），先确认 Key 与地址属于同一厂商。', 'en')).toBe(
      'api.openai.com rejected this key (401); check that the key and the URL belong to the same provider.',
    )
    expect(localizeMain('api.openai.com 返回了空的模型列表，先手动填写模型名。', 'en')).toBe(
      'api.openai.com returned an empty model list; type the model name.',
    )
    expect(
      localizeMain('relay.example 没有模型列表接口，显示上次拉到的列表；也可以直接手填模型名。', 'en'),
    ).toBe(
      'relay.example has no model list endpoint; showing the list fetched last time, and typing a name still works.',
    )
  })

  it('translates generated shell details', () => {
    expect(localizeMain('使用 Git Bash：C:\\Program Files\\Git\\bin\\bash.exe', 'en')).toBe(
      'Using Git Bash: C:\\Program Files\\Git\\bin\\bash.exe',
    )
    expect(localizeMain('自动选择 Git Bash：C:\\Git\\bash.exe', 'en')).toBe(
      'Using Git Bash automatically: C:\\Git\\bash.exe',
    )
    expect(localizeMain('使用 cmd.exe 执行。支持管道、重定向和 %VAR% 变量，兼容 .bat/.cmd。', 'en')).toBe(
      'Runs with cmd.exe. Pipes, redirects and %VAR% work, and .bat/.cmd files are supported.',
    )
  })

  it('translates feedback validation messages', () => {
    expect(localizeMain('请填写一句话概括', 'en')).toBe('Add a one-line summary.')
    expect(localizeMain('概括请控制在 80 个字符以内', 'en')).toBe(
      'The summary must be 80 characters or fewer.',
    )
    expect(localizeMain('联系方式请控制在 120 个字符以内', 'en')).toBe(
      'The contact must be 120 characters or fewer.',
    )
    expect(localizeMain('请填写一句话概括', 'zh-CN')).toBe('请填写一句话概括')
  })

  it('translates IPC errors and update messages', () => {
    expect(localizeMain('待办内容不能为空', 'en')).toBe('Todo content cannot be empty.')
    expect(localizeMain('发现新版本 v0.1.23（42 MB）。', 'en')).toBe('v0.1.23 is available (42 MB).')
    expect(localizeMain('检查更新失败：更新清单格式不正确。', 'en')).toBe(
      'Update check failed: The update manifest has the wrong format.',
    )
    expect(localizeMain('不允许从 evil.example 下载更新。', 'en')).toBe(
      'Updates cannot be downloaded from evil.example.',
    )
    expect(localizeMain('正在增量下载 v0.1.23… 42%', 'en')).toBe(
      'Downloading v0.1.23 incrementally… 42%',
    )
    expect(localizeMain('v0.1.23 已下载并通过校验（增量 1.3 MB），重启后安装。', 'en')).toBe(
      'v0.1.23 downloaded and verified (incremental, 1.3 MB); it installs after a restart.',
    )
  })

  it('translates the dev build messages that never touch a server', () => {
    // 开发版的更新只读本机目录：手机与英文界面拿到的就是这条 message。
    expect(localizeMain('正在检查本机更新目录…', 'en')).toBe('Checking the local update folder…')
    expect(localizeMain('本机目录里有新构建 v1.5.3-dev.202611302000（122.7 MB，无需联网）。', 'en')).toBe(
      'A newer local build v1.5.3-dev.202611302000 is ready (122.7 MB, no network needed).',
    )
    expect(
      localizeMain(
        '本机目录里有新构建 v1.5.3-dev.202611302000（122.7 MB），比已取到的 v1.5.3-dev.202611301025 更新。',
        'en',
      ),
    ).toBe(
      'A newer local build v1.5.3-dev.202611302000 is ready (122.7 MB); it is newer than the v1.5.3-dev.202611301025 already fetched.',
    )
    expect(
      localizeMain('已是最新构建：本机目录里没有比 v1.5.3-dev.202611302000 更新的安装包。', 'en'),
    ).toBe(
      'Already the newest build: the local update folder has nothing newer than v1.5.3-dev.202611302000.',
    )
    expect(localizeMain('正在从本机更新目录取 v1.5.3-dev.202611302000…', 'en')).toBe(
      'Copying v1.5.3-dev.202611302000 from the local update folder…',
    )
    expect(
      localizeMain('v1.5.3-dev.202611302000 已从本机更新目录取到并通过 SHA-256 校验，重启后安装。', 'en'),
    ).toBe(
      'v1.5.3-dev.202611302000 was copied from the local update folder and passed the SHA-256 check; it installs after a restart.',
    )
    expect(localizeMain('读取本机安装包失败：本机安装包 SHA-256 与清单不一致。', 'en')).toBe(
      "Reading the local installer failed: The local installer's SHA-256 does not match the manifest.",
    )
  })

  it('translates the reasons the local update folder reports', () => {
    expect(
      localizeMain('本机更新目录不可用：latest.json 不是有效的 JSON', 'en'),
    ).toBe('The local update folder is unusable: latest.json is not valid JSON')
    expect(
      localizeMain(
        '开发版不联网：本机更新目录里还没有开发版安装包（C:\\Users\\me\\AppData\\Roaming\\Pilot Dev\\dev-updates）。先跑 package-dev.mjs 出包（脚本会把安装包自动投放进来），再检查更新。',
        'en',
      ),
    ).toBe(
      'The dev build stays offline: The local update folder has no dev installer yet (C:\\Users\\me\\AppData\\Roaming\\Pilot Dev\\dev-updates). Run package-dev.mjs first (the script drops the installer in automatically), then check again.',
    )
    // 已下载待安装时，前缀是上一条状态，括号里是本次原因：两段都要翻。
    expect(
      localizeMain(
        'v1.5.3-dev.202611302000 已从本机更新目录取到并通过 SHA-256 校验，重启后安装。（本机更新目录暂无可读构建：latest.json 不是有效的 JSON）',
        'en',
      ),
    ).toBe(
      'v1.5.3-dev.202611302000 was copied from the local update folder and passed the SHA-256 check; it installs after a restart. (no readable build in the local update folder right now: latest.json is not valid JSON)',
    )
  })

  it('passes unknown and technical text through', () => {
    expect(localizeMain('ENOENT: no such file', 'en')).toBe('ENOENT: no such file')
  })
})

describe('localizeSessionTitle', () => {
  it('translates generated defaults while preserving user titles', () => {
    expect(localizeSessionTitle('新任务', 'en')).toBe('New task')
    expect(localizeSessionTitle('复盘评估', 'en')).toBe('Review')
    expect(localizeSessionTitle('复盘：检查发布流程', 'en')).toBe('Review: 检查发布流程')
    expect(localizeSessionTitle('复盘 · pilot', 'en')).toBe('Review · pilot')
    expect(localizeSessionTitle('修复：登录失败', 'en')).toBe('Fix: 登录失败')
    expect(localizeSessionTitle('新任务 · 副本', 'en')).toBe('New task · Copy')
    expect(localizeSessionTitle('Fix the sidebar', 'en')).toBe('Fix the sidebar')
    expect(localizeSessionTitle('新任务', 'zh-CN')).toBe('新任务')
  })
})

describe('localizeUpdateState', () => {
  it('localizes only the message', () => {
    const state: UpdateState = {
      status: 'idle',
      currentVersion: '0.1.22',
      channel: 'production',
      release: null,
      progress: 0,
      transferred: 0,
      total: 0,
      message: '尚未检查更新。',
      checkedAt: null,
      canInstall: false,
      elevationRequired: false,
      relocatingToUserDir: false,
    }
    expect(localizeUpdateState(state, 'en')).toEqual({ ...state, message: 'Not checked yet.' })
    expect(localizeUpdateState(state, 'zh-CN')).toEqual(state)
  })
})

describe('localizeChanges', () => {
  it('translates notes and leaves entries without notes alone', () => {
    const entries = [
      { path: 'a.ts', note: '二进制文件无法预览差异。' },
      { path: 'b.ts' },
    ]
    expect(localizeChanges(entries, 'en')).toEqual([
      { path: 'a.ts', note: 'This is a binary file, so its diff cannot be shown.' },
      { path: 'b.ts' },
    ])
  })
})

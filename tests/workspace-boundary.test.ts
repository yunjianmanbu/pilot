// 普通会话的工作区边界。
//
// 起因是一次真实的误执行：用户在「工作日志」工作区写日报，会话找不到素材后
// 直接 `cd "E:/code/CMCC/jiangnanjinzu-workspace"` 去另一个工作区里搜文件。
// 工具侧原本只判「专员的范围」，普通会话（没有座位）一律放行，于是另一个已注册
// 工作区和本工作区没有区别。
//
// 这里的断言全部落在 `workspace-boundary.ts` 与工具入口：普通会话跨工作区被拒、
// 自己的工作区与系统路径照常、专员的座位范围仍可跨（那是它的职责）。

import { describe, expect, it } from 'vitest'
import {
  WorkspaceBoundaryError,
  foreignWorkspace,
  insideRoot,
  requireOwnCommand,
  requireOwnWorkspace,
} from '../src/main/agent/workspace-boundary'
import type { ToolHost } from '../src/main/agent/tools/spec'
import type { Specialist } from '../src/shared/types'

const OWN = 'E:\\code\\CMCC\\工作日志'
const OTHER = 'E:\\code\\CMCC\\jiangnanjinzu-workspace'

const REGISTERED = [
  { path: OWN, name: '工作日志' },
  { path: OTHER, name: 'jiangnanjinzu-workspace' },
]

function host(extra: Partial<ToolHost> = {}): ToolHost {
  return {
    root: OWN,
    sessionId: 'session-1',
    workspaces: () => REGISTERED,
    ...extra,
  } as ToolHost
}

function specialist(overrides: Partial<Specialist> = {}): Specialist {
  return {
    id: 'spec-1',
    kind: 'general',
    name: '专员001',
    primaryRoot: '',
    memberRoots: [],
    goals: [],
    stage: 'build',
    evidence: [],
    sessionId: 'session-2',
    scope: 'all',
    workspacePaths: [],
    remoteScope: 'all',
    remoteHostIds: [],
    parentId: '',
    capabilities: ['tools', 'workspace'],
    keywords: [],
    autonomy: 'partner',
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  }
}

describe('insideRoot', () => {
  it('同一路径与子路径都算在内，前缀相同但不同目录不算', () => {
    expect(insideRoot(OWN, OWN)).toBe(true)
    expect(insideRoot(`${OWN}\\日报\\2026-12.md`, OWN)).toBe(true)
    expect(insideRoot('E:/code/CMCC/工作日志/日报', OWN)).toBe(true)
    // 只差一个字符的兄弟目录不能被字符串前缀糊过去
    expect(insideRoot('E:\\code\\CMCC\\工作日志2\\a.md', OWN)).toBe(false)
  })
})

describe('foreignWorkspace', () => {
  it('普通会话指到另一个已注册工作区时命中', () => {
    expect(foreignWorkspace(`${OTHER}\\src\\a.ts`, host())?.name).toBe('jiangnanjinzu-workspace')
  })

  it('自己的工作区与未注册的散目录都不算跨工作区', () => {
    expect(foreignWorkspace(`${OWN}\\memory\\x.md`, host())).toBeNull()
    expect(foreignWorkspace('E:\\code\\scattered\\notes.md', host())).toBeNull()
    expect(foreignWorkspace('C:\\Windows\\system32', host())).toBeNull()
  })

  it('专员的座位范围覆盖那个工作区时放行', () => {
    const seat = host({ specialist: () => specialist({ scope: 'all' }) })
    expect(foreignWorkspace(OTHER, seat)).toBeNull()
  })

  it('专员范围是「指定」而没勾那个工作区时仍然命中', () => {
    const seat = host({
      specialist: () => specialist({ scope: 'selected', workspacePaths: ['E:\\code\\other-repo'] }),
    })
    expect(foreignWorkspace(OTHER, seat)?.path).toBe(OTHER)
  })
})

describe('requireOwnWorkspace', () => {
  it('拒绝另一个工作区的绝对路径，并说明正确做法', () => {
    expect(() => requireOwnWorkspace(host(), `${OTHER}\\README.md`, '读取路径')).toThrow(
      /跨工作区访问被拒绝/,
    )
    expect(() => requireOwnWorkspace(host(), `${OTHER}\\README.md`, '读取路径')).toThrow(/jiangnanjinzu-workspace/)
  })

  it('拒绝错误带目标与被冒犯的工作区，上层据此弹授权卡片', () => {
    let caught: unknown
    try {
      requireOwnWorkspace(host(), `${OTHER}\\README.md`, '读取路径')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(WorkspaceBoundaryError)
    const boundary = caught as WorkspaceBoundaryError
    expect(boundary.workspace.path).toBe(OTHER)
    expect(boundary.workspace.name).toBe('jiangnanjinzu-workspace')
    expect(boundary.target).toContain('jiangnanjinzu-workspace')
  })

  it('相对路径按本工作区解析：跳出到别的已注册工作区被拒', () => {
    expect(() => requireOwnWorkspace(host(), '../jiangnanjinzu-workspace/README.md', 'cwd')).toThrow(
      /跨工作区访问被拒绝/,
    )
    // 从子目录往外跳也一样，基准是工作区根而不是当前目录
    expect(() =>
      requireOwnWorkspace(host({ root: `${OWN}\\日报` }), '../../jiangnanjinzu-workspace'),
    ).toThrow(/跨工作区访问被拒绝/)
  })

  it('相对路径跳到未注册目录仍放行（工作区之外不算跨区）', () => {
    expect(() => requireOwnWorkspace(host(), '../scattered/notes.md')).not.toThrow()
    expect(() => requireOwnWorkspace(host(), './memory/x.md')).not.toThrow()
  })

  it('自己的工作区与系统绝对路径照旧放行', () => {
    expect(() => requireOwnWorkspace(host(), `${OWN}\\memory\\x.md`)).not.toThrow()
    expect(() => requireOwnWorkspace(host(), 'C:\\Windows\\notepad.exe')).not.toThrow()
    expect(() => requireOwnWorkspace(host(), undefined)).not.toThrow()
  })

  it('Git Bash 盘符写法（/e/...、/cygdrive/e/...）也判跨工作区', () => {
    expect(() => requireOwnWorkspace(host(), '/e/code/CMCC/jiangnanjinzu-workspace', 'cwd')).toThrow(
      /跨工作区访问被拒绝/,
    )
    expect(() =>
      requireOwnWorkspace(host(), '/cygdrive/e/code/CMCC/jiangnanjinzu-workspace/README.md', '读取路径'),
    ).toThrow(/跨工作区访问被拒绝/)
    expect(() => requireOwnWorkspace(host(), '/e/code/CMCC/工作日志/memory/x.md')).not.toThrow()
  })

  it('工作区没人注册时无从判跨，按原行为放行', () => {
    expect(() => requireOwnWorkspace(host({ workspaces: () => [] }), `${OTHER}\\a.ts`)).not.toThrow()
  })
})

describe('requireOwnCommand', () => {
  it('命令里点名另一个工作区的绝对路径时被拒', () => {
    expect(() =>
      requireOwnCommand(host(), `cd "${OTHER}" && git status --short`),
    ).toThrow(/跨工作区访问被拒绝/)
  })

  it('反斜杠写法与大小写不同也认出来', () => {
    expect(() =>
      requireOwnCommand(host(), 'cd "e:/code/cmcc/JIANGNANJINZU-WORKSPACE" && ls'),
    ).toThrow(/跨工作区访问被拒绝/)
  })

  it('命令串里的相对跳转按 cwd 基准解析后一样被拒', () => {
    expect(() =>
      requireOwnCommand(host(), 'cd ../jiangnanjinzu-workspace && git status --short'),
    ).toThrow(/跨工作区访问被拒绝/)
    expect(() =>
      requireOwnCommand(
        host(),
        'cd ../../jiangnanjinzu-workspace/src && ls',
        '这条命令',
        `${OWN}\\日报`,
      ),
    ).toThrow(/跨工作区访问被拒绝/)
  })

  it('命令串里的本工作区内跳转与未注册目录放行', () => {
    expect(() => requireOwnCommand(host(), `cd "${OWN}" && cd ../工作日志2 && ls`)).not.toThrow()
    expect(() => requireOwnCommand(host(), 'cd ../scattered && ls')).not.toThrow()
  })

  it('本工作区路径、系统命令都放行', () => {
    expect(() => requireOwnCommand(host(), `cd "${OWN}" && node x.mjs`)).not.toThrow()
    expect(() => requireOwnCommand(host(), 'node node_modules/vitest/vitest.mjs run tests/a.test.ts')).not.toThrow()
  })

  it('Git Bash 盘符写法（/e/...、/cygdrive/e/...）也被拒', () => {
    expect(() =>
      requireOwnCommand(host(), 'cd /e/code/CMCC/jiangnanjinzu-workspace && ls -a'),
    ).toThrow(/跨工作区访问被拒绝/)
    expect(() =>
      requireOwnCommand(host(), 'cd /cygdrive/e/code/CMCC/jiangnanjinzu-workspace && ls'),
    ).toThrow(/跨工作区访问被拒绝/)
    expect(() =>
      requireOwnCommand(
        host(),
        `node -e "require('fs').readdirSync('/e/code/CMCC/jiangnanjinzu-workspace')"`,
      ),
    ).toThrow(/跨工作区访问被拒绝/)
  })

  it('MSYS 写法指向本工作区或系统目录时放行', () => {
    expect(() => requireOwnCommand(host(), 'cd /e/code/CMCC/工作日志 && ls')).not.toThrow()
    expect(() => requireOwnCommand(host(), 'ls /usr/bin /etc/hosts /dev/null')).not.toThrow()
  })
})

describe('requireOwnCommand：祖先工作区也注册在列时', () => {
  // 注册表里同时有 E:\code\CMCC（name=CMCC）与它下面的 E:\code\CMCC\工作日志：
  // 命令里写自己工作区的绝对路径就包含了祖先的路径字符串，以前会被子串匹配误判。
  const ANCESTOR = { path: 'E:\\code\\CMCC', name: 'CMCC' }
  const nested = () => host({ workspaces: () => [...REGISTERED, ANCESTOR] })

  it('命令里写本工作区的绝对路径（发日报给微信）不算跨区', () => {
    expect(() =>
      requireOwnCommand(
        nested(),
        `powershell -NoProfile -ExecutionPolicy Bypass -File .workbuddy/tools/wx_step.ps1 -Action sendfile -Path "${OWN}\\2026-12-18-孟祥玉-工作日志.html"`,
      ),
    ).not.toThrow()
  })

  it('真正指向祖先工作区根目录或它下面的其它目录时仍被拒', () => {
    expect(() => requireOwnCommand(nested(), 'ls "E:/code/CMCC"')).toThrow(/跨工作区访问被拒绝/)
    expect(() => requireOwnCommand(nested(), 'cat "E:/code/CMCC/docs/a.md"')).toThrow(/「CMCC」/)
  })

  it('指向兄弟工作区时命中的是兄弟工作区而不是祖先', () => {
    expect(() => requireOwnCommand(nested(), `cd "${OTHER}" && ls`)).toThrow(/jiangnanjinzu-workspace/)
  })
})

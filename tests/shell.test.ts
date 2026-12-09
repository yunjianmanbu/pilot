import { describe, expect, it } from 'vitest'
import {
  ensureGitBashToolPath,
  gitBashToolDirs,
  parseLoginEnvironment,
  resolveShellLaunch,
  shellInterpreterStatus,
  type ShellEnvironment,
} from '../src/main/shell'

function windowsEnv(overrides: Partial<ShellEnvironment> = {}): ShellEnvironment {
  return {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\system32\\cmd.exe' },
    bashPath: 'C:\\Program Files\\Git\\bin\\bash.exe',
    wslAvailable: false,
    ...overrides,
  }
}

describe('resolveShellLaunch', () => {
  it('auto prefers Git Bash and runs a non-login shell', () => {
    const launch = resolveShellLaunch('auto', 'echo $HOME && ls | head', windowsEnv())
    expect(launch).toEqual({
      file: 'C:\\Program Files\\Git\\bin\\bash.exe',
      // The login profile is captured once and merged into the child env, so
      // each command skips the ~1.8s startup-file cost.
      args: ['-c', 'echo $HOME && ls | head'],
      shell: false,
      label: 'Git Bash',
    })
  })

  it('auto falls back to WSL and then cmd.exe', () => {
    const wsl = resolveShellLaunch(
      'auto',
      'echo ok',
      windowsEnv({ bashPath: null, wslAvailable: true }),
    )
    expect(wsl.file).toBe('wsl.exe')
    expect(wsl.args).toEqual(['-e', 'bash', '-lc', 'echo ok'])
    expect(wsl.shell).toBe(false)

    const cmd = resolveShellLaunch(
      'auto',
      'echo ok > out.txt',
      windowsEnv({ bashPath: null, wslAvailable: false }),
    )
    expect(cmd.file).toBe('echo ok > out.txt')
    expect(cmd.args).toEqual([])
    expect(cmd.shell).toBe('C:\\Windows\\system32\\cmd.exe')
  })

  it('honors explicit cmd, bash and wsl selections', () => {
    const cmd = resolveShellLaunch('cmd', 'dir', windowsEnv())
    expect(cmd.file).toBe('dir')
    expect(cmd.shell).toBe('C:\\Windows\\system32\\cmd.exe')

    const bash = resolveShellLaunch('bash', 'pwd', windowsEnv())
    expect(bash.file).toBe('C:\\Program Files\\Git\\bin\\bash.exe')

    const wsl = resolveShellLaunch('wsl', 'pwd', windowsEnv({ wslAvailable: true }))
    expect(wsl.file).toBe('wsl.exe')
  })

  it('rejects an explicitly selected interpreter that is missing', () => {
    expect(() =>
      resolveShellLaunch('bash', 'pwd', windowsEnv({ bashPath: null })),
    ).toThrow(/Git Bash was not found/)
    expect(() =>
      resolveShellLaunch('wsl', 'pwd', windowsEnv({ wslAvailable: false })),
    ).toThrow(/WSL is not available/)
  })

  it('keeps the POSIX shell behavior and ignores the Windows setting', () => {
    const launch = resolveShellLaunch('wsl', 'echo ok', {
      platform: 'linux',
      env: { SHELL: '/bin/zsh' },
      bashPath: null,
      wslAvailable: false,
    })
    expect(launch.file).toBe('echo ok')
    expect(launch.args).toEqual([])
    expect(launch.shell).toBe('/bin/zsh')
    expect(launch.label).toBe('zsh')
  })
})

describe('parseLoginEnvironment', () => {
  it('parses NUL-separated env output and keeps values containing "="', () => {
    const parsed = parseLoginEnvironment(
      'PATH=/usr/bin:/c/Program Files/Git/bin\0NODE_OPTIONS=--max-old-space-size=4096\0URL=a=b\0',
    )
    expect(parsed['PATH']).toBe('/usr/bin:/c/Program Files/Git/bin')
    expect(parsed['NODE_OPTIONS']).toBe('--max-old-space-size=4096')
    expect(parsed['URL']).toBe('a=b')
  })

  it('ignores banner text printed before the first entry', () => {
    const parsed = parseLoginEnvironment('Welcome back!\nPATH=/usr/bin\0EDITOR=vim\0')
    expect(parsed).toEqual({ PATH: '/usr/bin', EDITOR: 'vim' })
  })

  it('drops per-process and Pilot variables', () => {
    const parsed = parseLoginEnvironment(
      'PWD=/old\0OLDPWD=/older\0SHLVL=3\0_=/usr/bin/env\0BASH_ENV=/tmp/hook.sh\0PILOT_API_KEY=secret\0BASH_FUNC_ls%%=() { }\0PATH=/usr/bin\0',
    )
    expect(parsed).toEqual({ PATH: '/usr/bin' })
  })

  it('drops absurdly large values', () => {
    const parsed = parseLoginEnvironment(`BLOB=${'x'.repeat(70_000)}\0PATH=/usr/bin\0`)
    expect(parsed).toEqual({ PATH: '/usr/bin' })
  })
})

describe('gitBashToolDirs and ensureGitBashToolPath', () => {
  const gitRoot = 'C:\\Program Files\\Git'
  const bashPath = `${gitRoot}\\bin\\bash.exe`
  const usrBin = `${gitRoot}\\usr\\bin`
  const mingwBin = `${gitRoot}\\mingw64\\bin`
  const exists = (path: string): boolean => path === usrBin || path === mingwBin

  it('derives usr/bin from the bash.exe location alone', () => {
    expect(gitBashToolDirs(bashPath, exists)).toEqual([usrBin, mingwBin])
  })

  it('works when bash.exe lives under usr/bin already', () => {
    expect(gitBashToolDirs(`${usrBin}\\bash.exe`, exists)).toEqual([usrBin, mingwBin])
  })

  it('prepends the directories when the profile PATH has no usr/bin', () => {
    const env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows\\system32;C:\\Program Files\\nodejs' }
    expect(ensureGitBashToolPath(env, bashPath, exists)).toBe(true)
    expect(env['PATH']).toBe(`${usrBin};${mingwBin};C:\\Windows\\system32;C:\\Program Files\\nodejs`)
  })

  it('leaves a POSIX PATH that already carries /usr/bin untouched', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/mingw64/bin:C:\\Windows\\system32' }
    expect(ensureGitBashToolPath(env, bashPath, exists)).toBe(false)
    expect(env['PATH']).toBe('/usr/bin:/mingw64/bin:C:\\Windows\\system32')
  })

  it('recognises the Windows form of usr/bin as already present', () => {
    const env: NodeJS.ProcessEnv = { PATH: `${usrBin};C:\\Windows\\system32` }
    expect(ensureGitBashToolPath(env, bashPath, exists)).toBe(false)
  })

  it('does nothing when no tool directory exists on disk', () => {
    const env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows\\system32' }
    expect(ensureGitBashToolPath(env, bashPath, () => false)).toBe(false)
    expect(env['PATH']).toBe('C:\\Windows\\system32')
  })

  it('falls back to the standard Git install when bash.exe is a System32 shim', () => {
    // 现场：run_shell 的 bash 报 MSYSTEM 为空、PATH 没有 /usr/bin，type -p bash
    // 指向 System32 的 shim。从 shim 推导不出 Git 目录，只能走安装位置回退。
    const shim = 'C:\\Windows\\System32\\bash.exe'
    const env: NodeJS.ProcessEnv = {
      PATH: 'C:\\Windows\\system32;C:\\Program Files\\nodejs',
      ProgramFiles: 'C:\\Program Files',
    }
    const exists = (path: string): boolean => path === usrBin
    expect(gitBashToolDirs(shim, exists, env)).toEqual([usrBin])
    expect(ensureGitBashToolPath(env, shim, exists)).toBe(true)
    expect(env['PATH']).toBe(`${usrBin};C:\\Windows\\system32;C:\\Program Files\\nodejs`)
  })

  it('writes into the Path key when that is how the environment spells it', () => {
    const env: NodeJS.ProcessEnv = { Path: 'C:\\Windows' }
    expect(ensureGitBashToolPath(env, bashPath, exists)).toBe(true)
    expect(env['Path']).toBe(`${usrBin};${mingwBin};C:\\Windows`)
    expect(env['PATH']).toBeUndefined()
  })
})

describe('shellInterpreterStatus', () => {
  it('reports the detected interpreter for each mode', () => {
    expect(shellInterpreterStatus('auto', windowsEnv()).effective).toBe('bash')
    expect(
      shellInterpreterStatus('auto', windowsEnv({ bashPath: null, wslAvailable: true })).effective,
    ).toBe('wsl')
    expect(
      shellInterpreterStatus('auto', windowsEnv({ bashPath: null, wslAvailable: false })).effective,
    ).toBe('cmd')
    expect(shellInterpreterStatus('bash', windowsEnv({ bashPath: null })).effective).toBe('missing')
    expect(shellInterpreterStatus('wsl', windowsEnv({ wslAvailable: false })).effective).toBe(
      'missing',
    )
  })

  it('mentions $SHELL on non-Windows platforms', () => {
    const status = shellInterpreterStatus('auto', {
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
      bashPath: null,
      wslAvailable: false,
    })
    expect(status.effective).toBe('posix')
    expect(status.detail).toContain('/bin/zsh')
  })
})

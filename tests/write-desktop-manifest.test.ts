import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * 写清单那一步是「手机点发布」曾经必然失败的地方：deploy-desktop-release.ps1 要求
 * latest.json 的版本等于 -Version，而升版本只改 package.json，清单里的 size/sha256
 * 又只能从打出来的安装包算。脚本必须在真实目录结构下自证，所以这里把脚本复制到
 * 一个临时仓库里跑（它按自身位置推导根目录，这是它「换个机器也能跑」的前提）。
 */
const here = dirname(fileURLToPath(import.meta.url))
const candidates = [
  resolve(here, '..', '..', 'scripts', 'write-desktop-manifest.mjs'),
  resolve(here, '..', '..', '..', 'scripts', 'write-desktop-manifest.mjs'),
]
// `find` 的返回值是 `string | undefined`；模块级的 `if (!script) throw` 不会窄化进
// 下面各个函数体，所以这里直接落成 string（找不到时仍然是同一句报错）。
const script =
  candidates.find((path) => {
    try {
      readFileSync(path)
      return true
    } catch {
      return false
    }
  }) ?? ''
if (!script) throw new Error(`找不到 write-desktop-manifest.mjs，试过：${candidates.join(' | ')}`)

const created: string[] = []
afterEach(() => {
  while (created.length) rmSync(created.pop() as string, { recursive: true, force: true })
})

const OLD_PAGE = `<!doctype html>
<script type="application/ld+json">
{ "downloadUrl": "https://download.medpilot.cc/pilot/Pilot-1.4.8-x64-setup.exe", "softwareVersion": "1.4.8" }
</script>
<a class="btn" href="https://download.medpilot.cc/pilot/Pilot-1.4.8-x64-setup.exe" data-download>下载</a>
<a href="https://download.medpilot.cc/pilot/Pilot-1.4.8-x64-setup.exe" data-desktop-download="windows-x64">Windows</a>
<ol class="release-list">
  <li class="release-item"><h3>v<b data-version>1.4.9</b></h3>
    <p class="release-note">这一版让手机点一次发布真的走到底。</p>
    <ul data-latest-points><li>写清单与下载链接一起对齐</li></ul>
  </li>
</ol>`

/** 造一个假仓库：pilot/scripts/<脚本>、pilot/site/{zh.html,latest.json}、pilot/release/。 */
function makeRepo(version = '1.4.9', withInstaller = true) {
  const root = mkdtempSync(join(tmpdir(), 'pilot-manifest-'))
  created.push(root)
  const pilotDir = join(root, 'pilot')
  mkdirSync(join(pilotDir, 'scripts'), { recursive: true })
  mkdirSync(join(pilotDir, 'site'), { recursive: true })
  mkdirSync(join(pilotDir, 'release'), { recursive: true })
  copyFileSync(script, join(pilotDir, 'scripts', 'write-desktop-manifest.mjs'))
  writeFileSync(join(pilotDir, 'site', 'zh.html'), OLD_PAGE)
  writeFileSync(
    join(pilotDir, 'site', 'latest.json'),
    `${JSON.stringify(
      {
        name: 'Pilot',
        version: '1.4.8',
        url: 'https://download.medpilot.cc/pilot/Pilot-1.4.8-x64-setup.exe',
        size: 1,
        sha256: 'old',
        platforms: {
          'windows-x64': {
            label: 'Windows 10 / 11 · x64',
            version: '1.4.8',
            file: 'Pilot-1.4.8-x64-setup.exe',
            url: 'https://download.medpilot.cc/pilot/Pilot-1.4.8-x64-setup.exe',
            size: 1,
            sha256: 'old',
            update: { kind: 'stale' },
          },
        },
      },
      null,
      2,
    )}\n`,
  )
  const payload = Buffer.alloc(2048, 7)
  if (withInstaller) writeFileSync(join(pilotDir, 'release', `Pilot-${version}-x64-setup.exe`), payload)
  return { root, pilotDir, payload }
}

const run = (root: string, args: string[]) => {
  try {
    const stdout = execFileSync(process.execPath, [join(root, 'pilot', 'scripts', 'write-desktop-manifest.mjs'), ...args], {
      encoding: 'utf8',
      cwd: root,
    })
    return { code: 0, stdout }
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string }
    return { code: failure.status ?? -1, stdout: `${failure.stdout ?? ''}${failure.stderr ?? ''}` }
  }
}

describe('写清单：安装包的 size / sha256 写进 latest.json', () => {
  it('顶层与 windows-x64 一起换版本，sha256 与真实文件一致，并清掉过期的 update 块', () => {
    const { root, pilotDir, payload } = makeRepo()
    const result = run(root, ['--version', '1.4.9', '--date', '2026-11-29'])
    expect(result.code).toBe(0)

    const manifest = JSON.parse(readFileSync(join(pilotDir, 'site', 'latest.json'), 'utf8'))
    const sha256 = createHash('sha256').update(payload).digest('hex')
    expect(manifest.version).toBe('1.4.9')
    expect(manifest.url).toBe('https://download.medpilot.cc/pilot/Pilot-1.4.9-x64-setup.exe')
    expect(manifest.size).toBe(payload.length)
    expect(manifest.sha256).toBe(sha256)
    expect(manifest.date).toBe('2026-11-29')
    const win = manifest.platforms['windows-x64']
    expect(win.version).toBe('1.4.9')
    expect(win.file).toBe('Pilot-1.4.9-x64-setup.exe')
    expect(win.size).toBe(payload.length)
    expect(win.sha256).toBe(sha256)
    // Windows 走整包更新，留着 update 会让清单自相矛盾。
    expect(win.update).toBeUndefined()
  })

  it('说明文字取页面里这一版的 release note，而不是上一版的', () => {
    const { root, pilotDir } = makeRepo()
    expect(run(root, ['--version', '1.4.9']).code).toBe(0)
    const win = JSON.parse(readFileSync(join(pilotDir, 'site', 'latest.json'), 'utf8')).platforms['windows-x64']
    expect(win.notes).toBe('这一版让手机点一次发布真的走到底。')
  })

  it('页面的 softwareVersion 与所有安装包引用一起对齐，否则官网会出现「写新版、下载旧包」', () => {
    const { root, pilotDir } = makeRepo()
    expect(run(root, ['--version', '1.4.9']).code).toBe(0)
    const page = readFileSync(join(pilotDir, 'site', 'zh.html'), 'utf8')
    expect(page).toContain('"softwareVersion": "1.4.9"')
    expect(page).toContain('Pilot-1.4.9-x64-setup.exe')
    expect(page).not.toContain('Pilot-1.4.8-x64-setup.exe')
    // 下载按钮的 href 是用户真正点到的东西，两处都要指向新包。
    expect(page.match(/Pilot-1\.4\.9-x64-setup\.exe/g)).toHaveLength(3)
  })

  it('--no-site 只写清单，不碰页面', () => {
    const { root, pilotDir } = makeRepo()
    expect(run(root, ['--version', '1.4.9', '--no-site']).code).toBe(0)
    expect(readFileSync(join(pilotDir, 'site', 'zh.html'), 'utf8')).toBe(OLD_PAGE)
    expect(JSON.parse(readFileSync(join(pilotDir, 'site', 'latest.json'), 'utf8')).version).toBe('1.4.9')
  })

  it('安装包不存在时退出码 1，且清单一个字都不改', () => {
    const { root, pilotDir } = makeRepo('1.4.9', false)
    const before = readFileSync(join(pilotDir, 'site', 'latest.json'), 'utf8')
    const result = run(root, ['--version', '1.4.9'])
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('找不到安装包')
    expect(readFileSync(join(pilotDir, 'site', 'latest.json'), 'utf8')).toBe(before)
  })

  it('版本号格式不对时退出码 2，不去猜', () => {
    const { root } = makeRepo()
    expect(run(root, ['--version', 'v1.4.9']).code).toBe(2)
    expect(run(root, []).code).toBe(2)
  })
})

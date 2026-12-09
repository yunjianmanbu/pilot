/**
 * 发版编排的纯逻辑：步骤表、参数解析、每一步要跑的命令。
 *
 * 为什么单独成文件：`pilot/scripts/release.mjs` 只负责「按顺序执行 + 汇总」，
 * 而「跑哪些步、每步的命令是什么、缺参数时该跳过还是报错」这些判据必须能被单测钉住——
 * 一条错命令在发版链路里就是「清单没跟上产物」或「把开发版推给所有用户」。
 *
 * 不做任何 IO：读文件、探测凭据、执行命令都在调用方。
 */

import { isDevReleaseVersion } from './release-channel.mjs'

/**
 * 发版步骤。顺序即执行顺序，改顺序前先想清楚依赖：
 *   - manifest 必须在 download 之前（deploy 脚本要求清单与产物一致）；
 *   - split 必须在 push / github-release 之前（后两者读 split 分支与开源线版本）；
 *   - github-release 必须在 assets 之前（资产挂在 Release 上）。
 *
 * `optional: true` 的步骤默认不跑（官网页面部署约 5 分钟，不是每版都改页面）。
 */
export const RELEASE_STEPS = [
  { id: 'manifest', title: '重算更新清单 pilot/site/latest.json 与官网页版本', kind: 'write' },
  { id: 'download', title: '上传安装包与清单到 download.medpilot.cc', kind: 'write' },
  { id: 'split', title: '重建开源分支 split/client、split/app、split/relay', kind: 'write' },
  { id: 'open-version', title: '本地校验开源线版本落差', kind: 'read' },
  { id: 'push-github', title: '推送三个仓库到 GitHub main', kind: 'write' },
  { id: 'push-gitee', title: '推送三个仓库到 Gitee main', kind: 'write' },
  { id: 'github-release', title: '建 / 更新桌面端 GitHub Release', kind: 'write' },
  { id: 'assets', title: '上传桌面端 GitHub Release 资产', kind: 'write' },
  { id: 'verify-remote', title: '远端校验开源线版本（GitHub + Gitee）', kind: 'read' },
  { id: 'site', title: '部署官网 pilot.medpilot.cc', kind: 'write', optional: true },
]

export const STEP_IDS = RELEASE_STEPS.map((s) => s.id)

/** 清单里的平台键 → 产物文件名里的版本段。`Pilot-1.5.3-x64-setup.exe` → `x64-setup.exe`。 */
const ARTIFACT_NAME = /^Pilot-\d+\.\d+\.\d+-(.+)$/

/**
 * 判断哪些平台有「本版」产物。
 *
 * 为什么要这一步：`refresh-desktop-manifest.mjs` 默认按清单现有版本重算所有平台，
 * 遇到只出了 Windows 包的一版（Linux / macOS 包还没打），它会把 mac / linux 的
 * `version` 一并改成新版，而 `file` 仍指向旧包——清单于是自相矛盾，端上按 version
 * 判定「有更新」却下到旧文件。所以发版编排只同步确实有本版产物的平台。
 *
 * 名字无法识别的条目一律算「有产物」：宁可像以前一样报不一致，也不要静默跳过。
 *
 * @param {Record<string, {file?: string}>} platforms profile 清单的 platforms 块
 * @param {string} version 产品版本号
 * @param {(file: string) => boolean} fileExists 判断 `pilot/release/<file>` 是否存在
 * @returns {{ include: string[], missing: Array<{ platform: string, expected: string }> }}
 */
export function resolveReleasePlatforms(platforms, version, fileExists) {
  const include = []
  const missing = []
  for (const [platform, entry] of Object.entries(platforms ?? {})) {
    const file = String(entry?.file ?? '')
    const match = ARTIFACT_NAME.exec(file)
    if (!match) {
      include.push(platform)
      continue
    }
    const expected = `Pilot-${version}-${match[1]}`
    if (fileExists(expected)) include.push(platform)
    else missing.push({ platform, expected })
  }
  return { include, missing }
}

/** 用法文本：`--help` 与参数出错时都打这一份，避免两处措辞不一致。 */
export const USAGE = `用法（在仓库根目录执行）：
  node pilot/scripts/release.mjs                        # 默认 DRY：只读检查真跑，写操作只打印
  node pilot/scripts/release.mjs --apply                # 真实发版：按步骤顺序执行，任一步失败即停
  node pilot/scripts/release.mjs --apply --only=download,split
  node pilot/scripts/release.mjs --apply --from=push-github
  node pilot/scripts/release.mjs --apply --skip=push-gitee,assets
  node pilot/scripts/release.mjs --apply --with-site    # 连官网页面一起部署

参数：
  --apply                   真实执行（默认 DRY）
  --version=<x.y.z>         产品版本号，缺省读 pilot/pilot/package.json
  --open-version=<x.y.z>    开源线版本号（GitHub Release 的 tag），缺省读 split/client 分支
  --only=<id,id>            只跑指定步骤
  --from=<id>               从某一步开始跑（含）
  --skip=<id,id>            跳过指定步骤
  --with-site               包含官网页面部署（默认跳过）
  --allow-dirty             允许 pilot/pilot 等子目录有未提交改动（原样传给 split-repos）
  --skip-full-verify        上传后不下载整包复算 SHA-256（传给 deploy-desktop-release.ps1）
  --user=<name>             部署账号，缺省读 PILOT_DEPLOY_USER
  --server=<host>           部署主机，缺省读 PILOT_DEPLOY_HOST
  --remote-owner=<u:g>      远端文件属主，默认 www:www
  --list                    只打印步骤清单
  --help                    打印本说明

退出码：0 = 全部通过（DRY 也算通过）；1 = 某一步失败；2 = 参数错误；3 = 预检不通过。
`

const VALUE_FLAGS = new Set(['version', 'open-version', 'only', 'from', 'skip', 'user', 'server', 'remote-owner'])

const splitList = (raw) =>
  String(raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

/**
 * 解析命令行。同时接受 `--key=value` 与 `--key value` —— 仓库里既有的脚本两种写法都有，
 * 记忆负担不该落在「这个脚本认哪种」上。
 *
 * @returns {{ apply:boolean, dry:boolean, version:string, openVersion:string, only:string[], from:string,
 *   skip:string[], user:string, server:string, remoteOwner:string, allowDirty:boolean, withSite:boolean,
 *   skipFullVerify:boolean, list:boolean, help:boolean, errors:string[] }}
 */
export function parseArgs(argv = []) {
  const plan = {
    apply: false,
    dry: true,
    version: '',
    openVersion: '',
    only: [],
    from: '',
    skip: [],
    user: '',
    server: '',
    remoteOwner: '',
    allowDirty: false,
    withSite: false,
    skipFullVerify: false,
    /** 本轮要同步的平台键；为空表示按脚本默认处理全部平台 */
    platforms: [],
    list: false,
    help: false,
    errors: [],
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      plan.errors.push(`多余的参数：${arg}`)
      continue
    }
    const eq = arg.indexOf('=')
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2)
    let value = eq >= 0 ? arg.slice(eq + 1) : undefined

    if (VALUE_FLAGS.has(key) && value === undefined) {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        plan.errors.push(`--${key} 需要值`)
        continue
      }
      value = next
      i += 1
    }

    switch (key) {
      case 'apply':
        plan.apply = true
        break
      case 'dry':
        plan.apply = false
        break
      case 'version':
        plan.version = value.trim()
        break
      case 'open-version':
        plan.openVersion = value.trim()
        break
      case 'only':
        plan.only = splitList(value)
        break
      case 'from':
        plan.from = value.trim()
        break
      case 'skip':
        plan.skip = splitList(value)
        break
      case 'user':
        plan.user = value.trim()
        break
      case 'server':
        plan.server = value.trim()
        break
      case 'remote-owner':
        plan.remoteOwner = value.trim()
        break
      case 'allow-dirty':
        plan.allowDirty = true
        break
      case 'with-site':
        plan.withSite = true
        break
      case 'skip-full-verify':
        plan.skipFullVerify = true
        break
      case 'list':
        plan.list = true
        break
      case 'help':
        plan.help = true
        break
      default:
        plan.errors.push(`未知参数：--${key}`)
    }
  }

  plan.dry = !plan.apply
  for (const id of [...plan.only, ...plan.skip, plan.from].filter(Boolean)) {
    if (!STEP_IDS.includes(id)) {
      plan.errors.push(`未知步骤：${id}（可用：${STEP_IDS.join(', ')}）`)
    }
  }
  return plan
}

/**
 * 选出本轮要跑的步骤。`--only` 不改顺序：即使写成 `--only=split,manifest`，
 * 也按 RELEASE_STEPS 的顺序执行，因为顺序本身就是依赖约束。
 */
export function selectSteps(plan) {
  let steps = RELEASE_STEPS.slice()
  if (!plan.withSite) steps = steps.filter((s) => !s.optional)
  if (plan.only.length) steps = steps.filter((s) => plan.only.includes(s.id))
  if (plan.from) {
    const index = steps.findIndex((s) => s.id === plan.from)
    if (index > 0) steps = steps.slice(index)
  }
  if (plan.skip.length) steps = steps.filter((s) => !plan.skip.includes(s.id))
  return steps
}

/** 产品版本号必须是 `x.y.z` 且不是开发版：开发版一旦进发布链路，用户会被推上自测包。 */
export function validateProductVersion(version) {
  const raw = String(version ?? '').trim()
  if (!/^\d+\.\d+\.\d+$/.test(raw)) {
    return { ok: false, reason: `版本号必须是 x.y.z（收到「${raw}」）` }
  }
  if (isDevReleaseVersion(raw)) {
    return { ok: false, reason: `${raw} 是开发版，不能进发布链路` }
  }
  return { ok: true, reason: '' }
}

const nodeStep = (base, script, args) => ({ ...base, bin: 'node', script, args })
const powershellStep = (base, script, args) => ({ ...base, bin: 'powershell', script, args })

/**
 * 把选中的步骤翻译成可执行命令。
 *
 * DRY 模式下尽量让人看到真实动作：能预演的脚本（push-github / push-gitee /
 * setup-github-repos / upload-release-assets / refresh-desktop-manifest）带上各自的
 * `--dry` / `--check` 真跑一次；没有预演开关的（deploy-desktop-release.ps1、
 * deploy-site.ps1）只打印命令。
 *
 * 返回项里 `skip` 非空表示这一步本轮不该跑（缺凭据、缺上游产物），执行器会打印 SKIP。
 *
 * @param {object} plan parseArgs 的结果，外加 detectedOpenVersion（预检读到的开源线版本）
 */
export function buildCommands(plan) {
  const version = plan.version
  const openVersion = plan.openVersion || plan.detectedOpenVersion || ''
  const deployUser = plan.user
  const deployServer = plan.server

  return selectSteps(plan).map((step) => {
    const base = { id: step.id, title: step.title, kind: step.kind }
    switch (step.id) {
      case 'manifest': {
        const args = ['--version', version]
        // 只同步有本版产物的平台：Windows-only 的一版不该把 mac / linux 的
        // version 改成新版而 file 仍指旧包
        if (plan.platforms?.length) args.push(`--platforms=${plan.platforms.join(',')}`)
        if (plan.dry) args.push('--check')
        return { ...nodeStep(base, 'refresh-desktop-manifest.mjs', args), dryRuns: true }
      }
      case 'download': {
        if (!deployUser || !deployServer) {
          return {
            ...base,
            skip: '缺部署凭据：传 --user= --server=，或设 PILOT_DEPLOY_USER / PILOT_DEPLOY_HOST',
          }
        }
        // deploy-desktop-release.ps1 的 -RemoteOwner 默认空（脚本内部按远端目录推断），
        // 传空串会覆盖那个默认，所以只在显式指定时才带这个参数。
        const args = ['-User', deployUser, '-Server', deployServer, '-Version', version]
        if (plan.remoteOwner) args.push('-RemoteOwner', plan.remoteOwner)
        if (plan.skipFullVerify) args.push('-SkipFullVerify')
        // 这个 ps1 没有预演开关（site 那个有 -WhatIf）：DRY 只打印，不执行
        return { ...powershellStep(base, 'deploy-desktop-release.ps1', args), dryRuns: false }
      }
      case 'split': {
        const args = plan.dry ? [] : ['--apply', '--force']
        if (plan.allowDirty) args.push('--allow-dirty')
        // 开源线版本显式钉死：产品版跨 major 后 minor 位推不出目标号，
        // 而开源线也不该跟着产品版每版上涨。读不到就交给 split 自己按落差推。
        if (openVersion) args.push(`--open-source-version=${openVersion}`)
        return { ...nodeStep(base, 'split-repos.mjs', args), dryRuns: true }
      }
      case 'open-version':
        return { ...nodeStep(base, 'verify-open-source-version.mjs', []), dryRuns: true }
      case 'push-github': {
        const args = plan.dry ? ['--dry'] : []
        return { ...nodeStep(base, 'push-github.mjs', args), dryRuns: true }
      }
      case 'push-gitee': {
        const args = plan.dry ? ['--dry'] : ['--force']
        return { ...nodeStep(base, 'push-gitee.mjs', args), dryRuns: true }
      }
      case 'github-release': {
        if (!openVersion) {
          return { ...base, skip: '读不到开源线版本：先跑 split 步骤，或用 --open-version= 指定' }
        }
        const args = ['--only=pilot', '--files=0', `--version=${openVersion}`]
        if (plan.dry) args.push('--dry')
        return { ...nodeStep(base, 'setup-github-repos.mjs', args), dryRuns: true }
      }
      case 'assets': {
        // 资产挂在开源仓的 Release 上，tag 是开源线版本，所以文件名也必须同号。
        // 用产品号会去找 Pilot-2.0.0-*.exe，而 Release 上是 v1.3.4。
        if (!openVersion) {
          return { ...base, skip: '读不到开源线版本：先跑 split 步骤，或用 --open-version= 指定' }
        }
        if (plan.hasOpenArtifacts === false) {
          return { ...base, skip: `本地没有 Pilot-${openVersion} 的安装包，Release 资产保持上一版` }
        }
        const args = [`--version=${openVersion}`, '--only=pilot']
        if (plan.dry) args.push('--dry')
        return { ...nodeStep(base, 'upload-release-assets.mjs', args), dryRuns: true }
      }
      case 'verify-remote':
        return { ...nodeStep(base, 'verify-open-source-version.mjs', ['--remote']), dryRuns: true }
      case 'site': {
        if (!deployUser || !deployServer) {
          return {
            ...base,
            skip: '缺部署凭据：传 --user= --server=，或设 PILOT_DEPLOY_USER / PILOT_DEPLOY_HOST',
          }
        }
        const args = ['-User', deployUser, '-Server', deployServer, '-Version', version]
        if (plan.remoteOwner) args.push('-RemoteOwner', plan.remoteOwner)
        // deploy-site.ps1 支持 -WhatIf：DRY 下真跑一遍预演，能看出它会传哪些文件
        if (plan.dry) args.push('-WhatIf')
        return { ...powershellStep(base, 'deploy-site.ps1', args), dryRuns: true }
      }
      default:
        return { ...base, skip: `未实现的步骤：${step.id}` }
    }
  })
}

/** 命令的人可读形式：`node pilot/scripts/x.mjs --a=b` / `powershell ... -File pilot/scripts/x.ps1 ...` */
export function formatCommand(step) {
  if (step.bin === 'powershell') {
    const tail = step.args.length ? ` ${step.args.join(' ')}` : ''
    return `powershell -NoProfile -ExecutionPolicy Bypass -File pilot/scripts/${step.script}${tail}`
  }
  const tail = step.args.length ? ` ${step.args.join(' ')}` : ''
  return `node pilot/scripts/${step.script}${tail}`
}

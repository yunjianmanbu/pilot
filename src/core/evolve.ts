/**
 * 自升级循环的手机端控制面。
 *
 * 循环本身在 `pilot/scripts/evolve-loop.mjs`（未打包）：observe → plan → 隔离候选 →
 * guard → bench → gate → review → merge → publish。这里只做三件事，不复制任何规则：
 *
 *   1. 读 `tmp/evolve/loop/state.json`，把候选的当前状态给手机；
 *   2. 用 `ELECTRON_RUN_AS_NODE` 起那个脚本，把最后输出流给手机（长任务不挂在请求上）；
 *   3. 合并 / 发布 / 回退三个动作原样转成一条命令，退出码与文案照抄脚本的。
 *
 * 为什么不让手机自己拼命令：`merge` 要求主工作区干净，`publish` 会真的改线上清单，
 * 这些前提只有主进程看得到。脚本是唯一真相，这里只当按工。
 *
 * 脚本随源码树存在，安装包里没有（候选不该能改自己怎么被发出去）。找不到脚本时
 * `available` 为 false，手机面板据此显示「这台电脑没有自升级脚本」，而不是一个假按钮。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { RunEvent } from '../shared/types'

/** 手机上一条候选需要知道的全部信息：够判「能不能点」，不够就说明缺什么。 */
export interface EvolveCandidateView {
  id: string
  title: string
  layer: string
  status: string
  signalId: string
  tree: string
  updatedAt: string
  gateVerdict: string
  gateReason: string
  healthVerified: boolean
  /** 拦下候选的越权改动（空数组 = guard 通过）。 */
  guardBlocks: string[]
  /**
   * 与现有版本的对比评分。判完才有；手机只显示「通过率前后」和「哪几题翻盘/回退」，
   * 不显示阈值与样本数——那两项由脚本自己保证，不需要人看。
   */
  compare: EvolveCompareView | null
  /**
   * 特异性题：只对本次改动有效的那几道题里，几道在旧代码上不成立、在新代码上成立。
   * 这是「改动真的产生了效果」的直接证据，不是通用题能给出的。
   */
  specific: EvolveSpecificView | null
  /** 改进素材从哪里来（运行记录 / 外部素材 / 可判分题）。 */
  sources: EvolveSourceView[]
  /** 改完之后的预期效果（一句）。 */
  effect: string
  /**
   * 平手之后那次「加题再判」的真实结果。null = 还没有跑过这一次，
   * 面板不能替它保证「脚本会继续」——只能如实说没跑。
   */
  escalation: EvolveEscalationView | null
  /**
   * 面板上那句说明，由脚本记录派生（`holdHintOf`）：只说已经发生的事。
   * 空串 = 已经判了胜负，不需要那句说明。
   */
  holdHint: string
  /** 候选落在哪个分支（`evolve/<id>`）：用户不点发布也不点取消，改动一直在那里可查。 */
  branch: string
  /** 改动已落盘到分支的提交（空 = 只在候选树工作区里，树丢了就没了）。 */
  commit: string
  /** 候选建树时的基提交：用来判断分支上到底多了什么，以及「工作区干净但有提交」是否算改动。 */
  baseCommit: string
  /** 流程节点：从收集素材到待发布，桌面与 App 读同一份，不各写一套映射。 */
  stages: EvolveStageView[]
  /** 当前节点下标（-1 = 已终结或失败）。 */
  stageIndex: number
  mergeCommit: string
  releasedVersion: string
  /** 三个按钮的可用性由脚本的迁移表决定，手机端不再各写一份判断。 */
  canMerge: boolean
  canPublish: boolean
  canRevert: boolean
  /** 能不能让 Pilot 在这棵候选树里写改动 / 写完之后继续跑闸门。 */
  canWrite: boolean
  canContinue: boolean
}

/** 一条素材来源：说清凭什么认定这个问题真实存在。 */
export interface EvolveSourceView {
  label: string
  detail: string
  /** 最多三条样本（file:line 或链接），手机上一行一条。 */
  samples: string[]
}

/**
 * 流程节点。用户只需要知道「现在跑到哪一步、还差哪步」，所以节点是按
 * 脚本的状态机派生的，不在界面里重新判断能不能发布。
 */
export interface EvolveStageView {
  key: 'collect' | 'plan' | 'isolate' | 'write' | 'judge' | 'ready'
  label: string
  status: 'done' | 'active' | 'pending' | 'failed'
}

/** 一键流水线的当前一步；用户看的是这个，不是脚本的六个子命令。 */
export interface EvolvePipelineView {
  /** collecting → writing → judging → waiting → done / failed */
  phase: 'collecting' | 'writing' | 'judging' | 'waiting' | 'done' | 'failed'
  note: string
  candidateId: string
  startedAt: string
  /**
   * 这一轮到底用了哪些素材（哪一类、几条、样本是什么）。
   * 用户问「提案从哪来的」时直接看这里，不用去读 signals.json。
   */
  sources: EvolveSourceView[]
  /**
   * 六个流程节点，由 phase 派生一次、两端同渲染：
   * 桌面与手机不各写一套「现在跑到哪」的判断。
   */
  stages: EvolveStageView[]
}

/** 与现有版本的对比评分（gate.json 的 comparison，去掉阈值与样本字段）。 */
export interface EvolveCompareView {
  suite: string
  /** 0..1 的通过率，旧 → 新。 */
  beforeRate: number
  afterRate: number
  /** 由败转胜 / 由胜转败的题名。 */
  gained: string[]
  regressed: string[]
  verdict: string
}

/** 特异性题摘要：几道题证明改动生效、几道没过（没过会阻断发布）。 */
export interface EvolveSpecificView {
  total: number
  passed: number
  /** 在旧代码上不成立、在新代码上成立的题（这才是本次改动的真实效果）。 */
  proven: string[]
  failed: string[]
}

/**
 * 平手之后那次扩题（加题再判一次）的结果。
 *
 * verdict=blocked 表示根本没跑成：那时 why 里是拦在哪一步，面板要把这句原样给人看，
 * 而不是继续说「脚本会继续加题」——说得到做不到比不说更坏。
 */
export interface EvolveEscalationView {
  verdict: string
  /** 写这条 running 记录的进程 id（缺省 = 旧记录没写）：用来判断「真的在跑」还是「进程已死」。 */
  pid?: number
  suite: string
  repeat: number
  finalIndex: number
  rungs: number
  spentTokens: number
  reason: string
  stop: string
  why: string
  /** ceiling：题集到顶（真结论）；budget：被预算拦住；failed：题库没跑成。空 = 旧记录。 */
  stopKind: string
  at: string
}

/** 版本对照表的一行：这个版本改了什么、成绩如何、怎么退回去。 */
export interface EvolveVersionView {
  version: string
  date: string
  candidateId: string
  title: string
  /** 通用题成绩（旧 → 新）。 */
  general: string
  /** 特异性题成绩（几道具分辨力的题证明了改动生效）。 */
  specific: string
  /** 可直接复制执行的回退命令。 */
  revert: string
  note: string
}

/** 手机上可选的一份题库基线：挑口径靠人，不靠猜。 */
export interface EvolveBaselineView {
  path: string
  label: string
  suite: string
  repeat: number
  tasks: number
  at: string
  /** repeat < 3 的基线不能用：`--compare` 会直接判 hold。 */
  usable: boolean
}

export interface EvolveState {
  /** 这台电脑的安装目录里有没有自升级脚本（从源码运行才有）。 */
  available: boolean
  root: string
  /** 正在后台跑的动作名；同一时刻只允许一个。 */
  running: string
  /**
   * 一键流水线（点「开始」后自动跑完收集→立项→隔离→写改动→判定）：
   * 用户只需要等一封邮件，然后决定发布还是取消。null = 没在流水线上。
   */
  pipeline: EvolvePipelineView | null
  lastRun: {
    action: string
    startedAt: string
    endedAt: string
    code: number | null
    tail: string[]
  } | null
  candidates: EvolveCandidateView[]
  /**
   * 版本对照表（`pilot/docs/evolve-versions.md`）：发布确认后自动增行。
   * 手机靠这个「随时看改进记录、随时退回去」，不需要读任何阈值。
   */
  versions: EvolveVersionView[]
  /** 最近的题库基线（`tmp/evolve` 下各层目录里的 summary.json），供代码层候选选口径。 */
  baselines: EvolveBaselineView[]
  /**
   * 主工作区状态。`merge` 要求干净：候选改动会与未提交改动混进同一个提交，
   * 回退时分不开。手机在点之前就该看到这条，而不是点完收到一条 exit 2。
   */
  worktree: {
    clean: boolean
    /** 脏在哪里（最多 8 条，与脚本的错误输出同源）。 */
    dirty: string[]
    /**
     * 主工作区里还压着的暂存（`git stash list`，最多 3 条）。
     * 手机点「暂存后合并/发布」会往这里放一份，跑完在同一个面板点「恢复」即可，
     * 不需要回电脑执行 `git stash pop`。
     */
    stashes: string[]
  }
  /**
   * 自升级源码的来路。安装版本没有源码树时，这里说明「正在自动拉」还是「拉失败了」。
   * 面板据此显示一句进度，而不是让人回电脑敲命令。
   */
  source?: {
    ready: boolean
    note: string
    /** 题库要用的客户端依赖：ready / installing / missing / error。 */
    deps: string
  }
}

/**
 * 脚本子进程的环境变量。
 *
 * 脚本起的是纯 Node（server shim 没有系统钥匙串），桌面端存的 Key 是 DPAPI 密文，
 * 它解不开——题库在开模型那一步报「Key 不可用」，面板上只显示「判定失败」。
 * 所以把本实例已解出来的 Key 经环境变量带过去：不打印、不落盘。
 */
export function evolveScriptEnv(
  base: NodeJS.ProcessEnv,
  key: string | null | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  const value = (key ?? '').trim()
  if (value) env['PILOT_API_KEY'] = value
  return env
}

export interface EvolveHostOptions {
  /**
   * 工作区仓库根（含 pilot/scripts/evolve-loop.mjs）。null = 这台电脑没有源码树。
   *
   * 传函数 = 需要时才探：安装版启动时 cwd 在安装目录里，仓库根往往在「打开过那个仓库」
   * 之后才存在。用固定值会把「之后才打开」判成永远不可用，于是手机上一排都是灰按钮。
   */
  root: string | null | (() => string | null)
  publish: (event: RunEvent) => void
  /**
   * 在候选树里起一个普通会话，让 Pilot 自己写改动。与自检、个人版走同一条路径：
   * 正常会话、正常沙箱、正常审批。
   */
  startSession?: (workspacePath: string, prompt: string) => Promise<{ sessionId: string }>
  /** 候选树是一棵 git worktree，要先登记成工作区才能开会话。 */
  addWorkspace?: (path: string) => Promise<void>
  /**
   * 收尾（clean / cancel / revert）之后把目录已不存在的候选项从工作区里摘掉。
   * 不传就只能等下次启动时由 store 自己清，手机上的工作区列表会多出几条点不开的空条目。
   */
  pruneWorkspaces?: () => Promise<void>
  /**
   * 找不到源码树时自动拉一份（安装版用官方 git 地址自举）。
   * 成功或失败都会推 `evolve.changed`，手机下次刷新看到的是进度或原因。
   * `onNote` 是过程中的进度（拉取/装依赖），面板拿它当实时说明。
   */
  prepare?: (onNote?: (note: string) => void) => Promise<{ ready: boolean; note: string; deps?: string }>
  /**
   * 等一个会话跑完（流水线的「写改动」步骤需要）。没有这个钩子就只能手动续跑，
   * 那又回到「用户要盯着」的老路；返回 ok=false 时流水线把原因写进面板。
   */
  waitSession?: (sessionId: string) => Promise<{ ok: boolean; note: string }>
  /**
   * 本实例解出来的模型 Key（`store.getApiKey()`），只交给脚本子进程用。
   * 没有它，题库子进程解不开桌面端存的密文，判定阶段永远失败。
   */
  modelKey?: () => string | null
}

const MERGEABLE = ['reviewed', 'rule-reviewed']
const REVERTABLE = ['merged', 'released']
/**
 * 候选树已存在且还没定案：可以让 Pilot 进去改，改完可以续跑。
 * `planned` 不在里面：工单排了但 worktree 还没建，写改动会找不到目录。
 */
const WRITABLE = ['started', 'guarded', 'gated', 'reviewed', 'rule-reviewed']
/**
 * 样本不足就不许判「更优」：`evolve-bench --compare` 对 repeat<3 一律判 hold，
 * 所以这里也只把 repeat≥3 的基线标成可用，不让人选一个注定得不出结论的口径。
 */
const MIN_REPEAT = 3
const TAIL_LINES = 60
/** 后台输出节流：一次循环几千行，逐个推会把手机和 IPC 都堵住。 */
const BROADCAST_INTERVAL_MS = 800
/**
 * 脚本状态 → 六个流程节点。用户看到的是「收集素材 / 排工单 / 隔离候选 / 写改动 /
 * 判定优劣 / 待你发布」，不再看到 observe、guard、gate 这些子命令名。
 */
const STAGE_LABELS: Array<{ key: EvolveStageView['key']; label: string }> = [
  { key: 'collect', label: '收集素材' },
  { key: 'plan', label: '整理提案' },
  { key: 'isolate', label: '隔离候选' },
  { key: 'write', label: '写改动' },
  { key: 'judge', label: '判定优劣' },
  { key: 'ready', label: '待你发布' },
]
const SCRIPT_RELATIVE = join('pilot', 'scripts', 'evolve-loop.mjs')
/**
 * 素材来源的中文说法：`observe` 写进 signals.json 的 kind 是英文枚举，
 * 面板上直接显示「会话执行记录 · 12 条」这种话，不显示 `tool-error`。
 */
const SOURCE_LABELS: Record<string, string> = {
  'bench-failure': '题库失败',
  'tool-error': '会话执行记录',
  'evolution-failure': '升级记录',
  reflection: '反思报告',
  'todo-stale': '遗留待办',
  'source-todo': '源码标记',
  'module-risk': '自检与内视',
  'corpus-problem': '外部问题素材',
}

/**
 * 从若干起点向上找含 `pilot/scripts/evolve-loop.mjs` 的目录。
 * 开发时起点是 `pilot/pilot`，其父目录正好是仓库根；安装包里一层都不会命中。
 */
export function findEvolveRoot(starts: string[]): string | null {
  for (const start of starts) {
    if (!start) continue
    let dir = resolve(start)
    for (let depth = 0; depth < 5; depth += 1) {
      if (existsSync(join(dir, SCRIPT_RELATIVE))) return dir
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return null
}

/**
 * 把「含脚本的目录」归一到它所属的主工作树。
 *
 * 候选树是一棵 git worktree，它自己也含 `pilot/scripts/evolve-loop.mjs`，而且会被
 * `addWorkspace` 登记成工作区——于是 `findEvolveRoot` 完全可能从候选树向上命中它。
 * 用候选树当根会读错三样东西：`git status`（候选自己的改动被当成「主工作区不干净」，
 * 合并与发布被误拦）、`tmp/evolve/loop/state.json`（每个 worktree 一份）、
 * `pilot/docs/evolve-versions.md`（候选停在旧提交，台账里看不到新行）。
 * `git worktree list` 的第一条就是主工作树，命中 worktree 时回到那里。
 * 不是仓库 / git 不可用 / 只有一棵树时原样返回。
 */
export function primaryWorktree(dir: string): string {
  const result = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 10_000,
  })
  if (result.status !== 0) return dir
  for (const line of String(result.stdout ?? '').split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue
    const path = line.slice('worktree '.length).trim()
    return path ? resolve(path) : dir
  }
  return dir
}

/**
 * PATH 里能不能找到 node。
 *
 * 安装版平时用自己（Electron 加 ELECTRON_RUN_AS_NODE 就是 node）跑脚本，但升级器会替换
 * 安装目录里的可执行文件；那一刻 `process.execPath` 可能指向已经不存在的路径。
 * 这时退回系统 node，总比给手机一句 `ENOENT` 好。
 */
export function nodeOnPath(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env['PATH'] ?? env['Path'] ?? ''
  const separator = process.platform === 'win32' ? ';' : ':'
  const exts = process.platform === 'win32' ? ['.exe', ''] : ['']
  for (const entry of raw.split(separator)) {
    const dir = entry.trim().replace(/^"|"$/g, '')
    if (!dir) continue
    for (const ext of exts) {
      const candidate = join(dir, `node${ext}`)
      if (existsSync(candidate)) return candidate
    }
  }
  return ''
}

/**
 * 状态机 → 流程节点。只看 status 就能算出来，不需要另存一份进度：
 * 少一处与脚本不同步的地方，也就能在脚本自己前进时自动跟上。
 */
export function stagesOf(status: string): { stages: EvolveStageView[]; index: number } {
  const reached: Record<string, number> = {
    observed: 0,
    planned: 1,
    started: 2,
    guarded: 2,
    gated: 4,
    'rule-reviewed': 4,
    reviewed: 5,
    merged: 5,
    released: 5,
  }
  const failed = status === 'rejected' || status === 'abandoned'
  // 停在待发布才是「可以发布」；rejected 不算失败节点，它只是没通过判定。
  const index = failed ? STAGE_LABELS.findIndex((item) => item.key === 'judge') : (reached[status] ?? -1)
  const stages = STAGE_LABELS.map((stage, position) => {
    if (failed) {
      return { ...stage, status: position <= index ? 'done' : 'pending' } as EvolveStageView
    }
    if (index < 0) return { ...stage, status: 'pending' } as EvolveStageView
    if (position < index) return { ...stage, status: 'done' } as EvolveStageView
    if (position === index) return { ...stage, status: 'active' } as EvolveStageView
    return { ...stage, status: 'pending' } as EvolveStageView
  })
  return { stages, index }
}

/**
 * 流水线的 phase → 六个节点。与 `stagesOf` 同一张表，所以「开始」之后的进度
 * 和候选自己的状态永远不会说两套话。
 *
 * 失败时不抹掉已完成的部分：沿用上一份 stages，把正在做的那一步标成 failed，
 * 剩下的保持 pending。这样用户看到的不是一片空白，而是「跑到第几步停的」。
 */
export function pipelineStages(
  phase: EvolvePipelineView['phase'],
  candidateId: string,
  previous?: EvolveStageView[],
): EvolveStageView[] {
  /** 当前正在做第几个节点（-1 = 已终结）。 */
  const active =
    phase === 'collecting'
      ? 0
      : phase === 'writing'
        ? candidateId
          ? 3
          : 2
        : phase === 'judging'
          ? 4
          : phase === 'waiting' || phase === 'done'
            ? 5
            : -1
  if (phase === 'failed') {
    const base = previous?.length === STAGE_LABELS.length ? previous : STAGE_LABELS.map((stage) => ({ ...stage, status: 'pending' as const }))
    let marked = false
    return base.map((stage) => {
      if (marked || stage.status !== 'active') {
        return stage.status === 'active' && marked ? { ...stage, status: 'done' } : stage
      }
      marked = true
      return { ...stage, status: 'failed' }
    })
  }
  return STAGE_LABELS.map((stage, position) => ({
    ...stage,
    status: phase === 'done' || position < active ? 'done' : position === active ? 'active' : 'pending',
  }))
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    // 脚本写 state.json 不是原子的：读一半就解析失败。返回 null 让调用方保留上一份。
    return null
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

/**
 * 扩题记录：`state.candidates.<id>.escalation`（脚本写）。
 *
 * 没有这个字段就是从来没跑过扩题，返回 null，面板据此如实说「还没跑」，
 * 而不是把「脚本会继续」写成已经发生的事实。blocked 时 why 是拦在哪一步。
 */
export function escalationOf(raw: unknown): EvolveEscalationView | null {
  const entry = asRecord(raw)
  const verdict = String(entry['verdict'] ?? '').trim()
  if (!verdict) return null
  return {
    verdict,
    pid: Number(entry['pid'] ?? 0) || 0,
    suite: String(entry['suite'] ?? ''),
    repeat: Number(entry['repeat'] ?? 0) || 0,
    finalIndex: Number(entry['finalIndex'] ?? -1),
    rungs: Number(entry['rungs'] ?? 0) || 0,
    spentTokens: Number(entry['spentTokens'] ?? 0) || 0,
    reason: String(entry['reason'] ?? '').slice(0, 300),
    stop: String(entry['stop'] ?? '').slice(0, 300),
    why: String(entry['why'] ?? '').slice(0, 300),
    stopKind: String(entry['stopKind'] ?? ''),
    at: String(entry['at'] ?? ''),
  }
}

/**
 * 面板上那句「平手说明」的全部文案。
 *
 * 集中成一张表是为了两件事：一是英文词典要能静态看到这些键（它们不经过 `t('字面量')`，
 * 而是 `t(holdHint)` 动态翻译，测试靠这张表认定「用过」）；二是五种状态只有这六句话，
 * 散在函数里很快就会有人加一种状态却漏译文。
 */
export const HOLD_HINT_TEXT = {
  /** 门禁还没判：等这一轮自己跑完。 */
  unjudged: '还没有判高低，等这一轮自己跑完就会填上。',
  /** 判了平手，但扩题一次都没跑过：不能说「会继续」也不能说「仍是平手」。 */
  noEscalation: '这一轮没分出高低，还没有加题再判：点「开始」会接着跑一次，结果写在这里。',
  /** 扩题正在跑：几十次真模型，小时级。 */
  running: '正在加题再判（要跑几十次真模型），跑完会把结果写在这里。',
  /**
   * 记录写着「正在跑」，但扩题目录已经很久没有新文件落盘：进程断了。
   * 旧行为是照抄 running，面板上就永远停在「正在跑」——用户等一晚上也不会有结果。
   */
  interrupted: '上次加题跑到一半被打断了（进程已不在），不算平手；点「开始」会接着跑这一级，已跑完的那棵树会复用。',
  /** 扩题根本没启动（树脏、依赖缺、模型被拒）：原因另行原样展示。 */
  blocked: '加题再判没跑成，原因见下；修好后点「开始」会再试一次。',
  /** 扩题跑到一半被预算拦住或进程断了：题库没跑完，不算结论。 */
  stopped: '加题还没跑完（原因见下），不算平手；清掉拦点后再跑一次会接着加题。',
  /** 扩题真跑完了，结果仍是平手。 */
  tie: '已加题再判一次，仍是平手。',
} as const

/**
 * 面板上那一行说明：只说已经发生的事。
 *
 * 旧文案在「门禁判平手」时无条件写「脚本会继续加题再判一次」，而真因是扩题被基线树
 * 脏数据拦住、根本没启动；用户看到的是一句永远不兑现的承诺。现在按 escalation 真实记录说话。
 */
/**
 * 扩题多久没有新文件落盘就算「进程断了」。
 *
 * 题库是每题写一次 progress.json（一道题一分多钟），20 分钟没有新文件就不是在跑；
 * 取 20 分钟是为了不把「正在跑一道特别慢的题」误判成中断。
 */
export const ESCALATION_STALE_MS = 20 * 60 * 1000

/** 扩题期间最后一次落盘的时刻（`escalate/` 下的 progress.json / summary.json）。0 = 一个都没有。 */
export function escalateActivityAt(loopRoot: string, id: string): number {
  if (!loopRoot || !id) return 0
  let latest = 0
  const walk = (dir: string, depth: number): void => {
    if (depth > 3) return
    let entries: Dirent[] = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      if (!entry.name.endsWith('.json')) continue
      try {
        const at = statSync(full).mtimeMs
        if (at > latest) latest = at
      } catch {
        // 正在写的时间点读不到就算了
      }
    }
  }
  walk(join(loopRoot, 'candidates', id, 'escalate'), 0)
  return latest
}

/**
 * 这条 `running` 记录是不是已经死了。
 *
 * 上一轮的真实现象：脚本进程被打断，state.json 里仍是 `verdict: 'running'`，
 * 面板于是继续写「正在跑／脚本会继续加题」，而根本没有进程。导出是为了能单测。
 */
export function escalationIsStale(
  loopRoot: string,
  id: string,
  escalation: EvolveEscalationView | null,
  now = Date.now(),
): boolean {
  if (!escalation || escalation.verdict !== 'running') return false
  // 先看写入那条记录的进程还在不在：这是确定性证据，不用等超时。
  // 进程不在 = 真中断，哪怕文件是一分钟前刚写的。
  if (escalation.pid && escalation.pid > 0) {
    try {
      process.kill(escalation.pid, 0)
      return false
    } catch {
      return true
    }
  }
  const activity = Math.max(escalateActivityAt(loopRoot, id), Date.parse(escalation.at) || 0)
  // 连记录时刻都没有，说明这条记录本身就是坏的：按中断处理，别永久显示「正在跑」。
  if (!activity) return true
  return now - activity > ESCALATION_STALE_MS
}

export function holdHintOf(
  gateVerdict: string,
  escalation: EvolveEscalationView | null,
  options: { stale?: boolean } = {},
): string {
  if (!gateVerdict) return HOLD_HINT_TEXT.unjudged
  if (gateVerdict !== 'hold') return ''
  // 只给一句固定句（可翻译），具体原因放 escalation.why / escalation.stop 原样展示。
  if (!escalation) return HOLD_HINT_TEXT.noEscalation
  if (escalation.verdict === 'running') return options.stale ? HOLD_HINT_TEXT.interrupted : HOLD_HINT_TEXT.running
  if (escalation.verdict === 'blocked') return HOLD_HINT_TEXT.blocked
  // stopped = 被预算拦住或中途断了：题库根本没跑完，不能写成「又比了一次仍是平手」。
  if (escalation.verdict === 'stopped') return HOLD_HINT_TEXT.stopped
  return HOLD_HINT_TEXT.tie
}

/**
 * 「判定优劣」当前跑到第几题。
 *
 * 这一关要跑十几到几十次真模型（一次一分多钟），面板上只有一句「正在判定」就分不清
 * 「在跑」和「卡住」。evolve-bench 每题写一份 progress.json，这里把最新那份翻成一句人话。
 * 基线那一轮写在 baselines/<sha>/ 下，所以按目录找最新文件，而不是写死候选的路径。
 *
 * 导出是为了能被单测：这条文案出错时人看到的恰好是「一切正常」。
 */
export function judgeProgressText(loopRoot: string): string {
  if (!loopRoot) return ''
  const files: { file: string; mtime: number }[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return
    let entries: Dirent[] = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        // worktrees 是整棵源码树，里面没有题库进度；数据目录更不该被扫。
        if (entry.name === 'worktrees' || entry.name === 'ws' || entry.name === 'data') continue
        walk(full, depth + 1)
        continue
      }
      if (entry.name !== 'progress.json') continue
      try {
        files.push({ file: full, mtime: statSync(full).mtimeMs })
      } catch {
        // 正在写的时间点读不到就算了，下一轮再来。
      }
    }
  }
  walk(loopRoot, 0)
  if (files.length === 0) return ''
  files.sort((a, b) => b.mtime - a.mtime)
  const progress = asRecord(readJsonFile(files[0]!.file))
  const total = Number(progress['total'] ?? 0)
  if (!total) return ''
  if (String(progress['phase'] ?? '') === 'finished') return `题库跑完了（${total} 次），正在算对比与门禁…`
  const index = Math.min(Number(progress['index'] ?? 0), total)
  const done = Number(progress['done'] ?? 0)
  const task = String(progress['task'] ?? '')
  return `正在跑题库：第 ${index}/${total} 次（${task}），已完成 ${done} 次`
}

export function createEvolveControls(
  deps: EvolveHostOptions,
): {
  state(): Promise<EvolveState>
  action(action: string, params: Record<string, unknown>): Promise<unknown>
} {
  const rootCache: { value: string } = { value: typeof deps.root === 'string' ? deps.root : '' }
  let rootNormalized = false
  /** 上一次已经告警过的失活路径：同一路径只告一次，避免列表刷新时刷几遍日志。 */
  let warnedRoot = ''
  /**
   * 仓库根。探到一次就固定：候选树与基线都记在它下面，换根会让两套状态混在一起。
   * 探不到时不缓存失败结果，下次请求还会再试（人可能刚在电脑上打开那个仓库）。
   *
   * 命中候选 worktree 时归一回主工作树（见 `primaryWorktree`）：面板上的「主工作区
   * 有没有未提交改动」和版本台账都必须来自主仓库，否则候选自己的未提交改动会把
   * 合并与发布误拦，台账也会显示成空。归一结果同样缓存，只跑一次 git。
   */
  const rootOf = (): string => {
    // 缓存下来的根可能已经不在了：自举的源码树被重建、候选 worktree 被清理、仓库被移走。
    // 继续拿它当 cwd，Windows 只会回一句 `spawn <Pilot.exe> ENOENT`（退出码 -4058），
    // 看着像程序文件丢了，其实是工作目录不存在。
    if (rootCache.value && !existsSync(rootCache.value)) {
      if (warnedRoot !== rootCache.value) {
        warnedRoot = rootCache.value
        console.warn(`[pilot] 自升级仓库根已不存在，重新探测：${rootCache.value}`)
      }
      rootCache.value = ''
      rootNormalized = false
    }
    if (!rootCache.value) {
      if (typeof deps.root === 'function') rootCache.value = deps.root() ?? ''
      rootNormalized = false
    }
    if (!rootCache.value) return ''
    if (!rootNormalized) {
      rootCache.value = primaryWorktree(rootCache.value)
      rootNormalized = true
    }
    // 重新探测也可能落到一个不存在的路径（固定字符串形式的 root、git 里没 prune 的 worktree）。
    // 这时报「没有源码树」让面板去准备，而不是留一个点了必失败的按钮。
    if (!existsSync(rootCache.value)) {
      if (warnedRoot !== rootCache.value) {
        warnedRoot = rootCache.value
        console.warn(`[pilot] 自升级仓库根不可用：${rootCache.value}`)
      }
      rootCache.value = ''
      return ''
    }
    warnedRoot = ''
    return rootCache.value
  }
  let running: string = ''
  let lastRun: EvolveState['lastRun'] = null
  let pipeline: EvolvePipelineView | null = null
  let tail: string[] = []
  let child: ChildProcess | null = null
  let broadcastTimer: NodeJS.Timeout | null = null
  let lastBroadcastAt = 0

  const scriptOf = (): string => {
    const repo = rootOf()
    return repo ? join(repo, SCRIPT_RELATIVE) : ''
  }

  /**
   * 起脚本用的解释器。
   *
   * 正常是 Electron 自己（`ELECTRON_RUN_AS_NODE=1` 等于 node）。但升级器替换安装目录里的
   * 可执行文件后，正在跑的进程 `process.execPath` 可能已经不在磁盘上，此时 spawn 只会给
   * `ENOENT` + 退出码 -4058；退回系统 node 至少能让这一轮跑起来。
   *
   * Key 必须在 env 里带过去：脚本起的是纯 Node（server shim 没有系统钥匙串），
   * 桌面端存下来的 Key 是 DPAPI 密文，它解不开——于是题库在开模型那一步就报
   * 「Key 不可用/未配置」，人在面板上只看到「判定失败」，重配多少次都一样。
   * 只走环境变量，不打印、不落明文。
   */
  const runtimeOf = (): { command: string; env: NodeJS.ProcessEnv } => {
    const env: NodeJS.ProcessEnv = evolveScriptEnv(process.env, deps.modelKey?.())
    const self = process.execPath
    if (self && existsSync(self)) {
      env['ELECTRON_RUN_AS_NODE'] = '1'
      return { command: self, env }
    }
    const system = nodeOnPath()
    if (system) {
      delete env['ELECTRON_RUN_AS_NODE']
      return { command: system, env }
    }
    return { command: '', env }
  }

  /** 脚本的 cwd 必须真的存在；不存在时退回脚本所在目录，别让 spawn 去撞 ENOENT。 */
  const cwdOf = (script: string): string => {
    const repo = rootOf()
    return repo && existsSync(repo) ? repo : dirname(script)
  }

  const launch = (script: string, args: string[]): ChildProcess => {
    const runtime = runtimeOf()
    if (!runtime.command) {
      throw new Error(
        `找不到可用的 Node 运行时：Pilot 的程序文件（${process.execPath}）不在原路径，PATH 里也没有 node。重启 Pilot 后再试。`,
      )
    }
    return spawn(runtime.command, [script, ...args], {
      cwd: cwdOf(script),
      env: runtime.env,
      windowsHide: true,
    })
  }

  /** 把 spawn 的 ENOENT 翻成能照做的说明：手机不该只看到「退出码 -4058」。 */
  const spawnErrorText = (error: Error): string => {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') return `启动失败：${error.message}`
    const repo = rootOf()
    if (!repo || !existsSync(repo)) {
      return `启动失败：自升级仓库目录已不存在（${repo || '未找到'}），已重新探测，请刷新面板后重试。`
    }
    return `启动失败：找不到可执行的 Node（${process.execPath}）。Pilot 的程序目录在升级后可能已被移动，重启 Pilot 后再试。`
  }
  const stateFileOf = (): string => {
    const repo = rootOf()
    return repo ? join(repo, 'tmp', 'evolve', 'loop', 'state.json') : ''
  }

  const notify = (): void => {
    deps.publish({ type: 'evolve.changed' })
  }

  /** 节流广播：最后一批输出可能落在窗口里，结束时再补一次（见 finally）。 */
  const broadcastSoon = (): void => {
    const now = Date.now()
    if (now - lastBroadcastAt >= BROADCAST_INTERVAL_MS) {
      lastBroadcastAt = now
      notify()
      return
    }
    if (broadcastTimer) return
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null
      lastBroadcastAt = Date.now()
      notify()
    }, BROADCAST_INTERVAL_MS)
  }

  const push = (chunk: string): void => {
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.trim()) continue
      tail.push(line.slice(0, 400))
    }
    if (tail.length > TAIL_LINES) tail = tail.slice(-TAIL_LINES)
    broadcastSoon()
  }

  /**
   * 起一条后台命令。手机请求立即返回：循环一轮可能几十分钟，
   * 挂在请求上只会得到超时，而不是一个还在跑的任务。
   */
  const runBackground = (action: string, args: string[]): { started: true } => {
    const script = scriptOf()
    if (!script) throw new Error('这台电脑上没有找到自升级脚本所在的源码仓库，无法在手机上触发')
    if (running) throw new Error(`已有自升级任务在跑（${running}），等它结束再试`)
    if (!existsSync(script)) {
      throw new Error(`自升级脚本不在这台电脑上（${script}），源码树可能刚被重建；请刷新面板后重试`)
    }
    const startedAt = new Date().toISOString()
    tail = []
    running = action
    lastRun = { action, startedAt, endedAt: '', code: null, tail }
    notify()
    let finished = false
    const finish = (code: number | null): void => {
      if (finished) return
      finished = true
      running = ''
      child = null
      lastRun = { action, startedAt, endedAt: new Date().toISOString(), code, tail }
      if (broadcastTimer) {
        clearTimeout(broadcastTimer)
        broadcastTimer = null
      }
      notify()
    }
    let attempt = 0
    const start = (): void => {
      let proc: ChildProcess
      try {
        proc = launch(script, args)
      } catch (error) {
        push(spawnErrorText(error as Error))
        finish(null)
        return
      }
      child = proc
      // 升级器换文件、杀软扫新 exe 时 ENOENT 是短暂的：等一会儿换个解释器再试一次，
      // 而不是让人对着一条退出码 -4058 猜。
      let retrying = false
      proc.stdout?.on('data', (data: Buffer) => push(data.toString('utf8')))
      proc.stderr?.on('data', (data: Buffer) => push(data.toString('utf8')))
      proc.on('error', (error: Error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && attempt < 1) {
          attempt += 1
          retrying = true
          push(`启动失败一次（${error.message}），0.8 秒后换一个 Node 运行时重试…`)
          setTimeout(start, 800)
          return
        }
        push(spawnErrorText(error))
        finish(null)
      })
      proc.on('close', (code) => {
        if (retrying) return
        finish(code)
      })
    }
    start()
    return { started: true }
  }

  /** 快动作（git 提交、清理）同步等结果：手机上要看到退出码而不是「已开始」。 */
  const runForeground = (args: string[]): Promise<{ code: number; output: string }> =>
    new Promise((resolvePromise) => {
      const script = scriptOf()
      if (!script) {
        resolvePromise({ code: 2, output: '这台电脑上没有找到自升级脚本所在的源码仓库' })
        return
      }
      if (!existsSync(script)) {
        resolvePromise({ code: 2, output: `自升级脚本不在这台电脑上（${script}）` })
        return
      }
      const lines: string[] = []
      let settled = false
      let attempt = 0
      const done = (result: { code: number; output: string }): void => {
        if (settled) return
        settled = true
        resolvePromise(result)
      }
      const start = (): void => {
        let proc: ChildProcess
        try {
          proc = launch(script, args)
        } catch (error) {
          done({ code: 2, output: spawnErrorText(error as Error) })
          return
        }
        let retrying = false
        proc.stdout?.on('data', (data: Buffer) => lines.push(data.toString('utf8')))
        proc.stderr?.on('data', (data: Buffer) => lines.push(data.toString('utf8')))
        proc.on('error', (error: Error) => {
          // 与后台任务同一类瞬时失败：换运行时再来一次。
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' && attempt < 1) {
            attempt += 1
            retrying = true
            setTimeout(start, 800)
            return
          }
          done({ code: 2, output: spawnErrorText(error) })
        })
        proc.on('close', (code) => {
          if (retrying) return
          done({ code: code ?? 2, output: lines.join('').slice(-4_000).trim() })
        })
      }
      start()
    })

  /**
   * 自升级源码自举：安装版一开始没有源码树，这里拉一次（后台，不挡面板）。
   * 成功/失败都推一条 `evolve.changed`，面板下一刷就是新状态。
   */
  let preparing: Promise<void> | null = null
  let prepareNote = ''
  let prepareDeps = ''
  let prepareFailedAt = 0
  const kickPrepare = (): void => {
    if (!deps.prepare || preparing) return
    // 失败后 60 秒内不重试：git 不通时不能把手机面板刷成一串并行 clone。
    if (prepareFailedAt && Date.now() - prepareFailedAt < 60_000) return
    preparing = (async () => {
      try {
        const result = await deps.prepare!((note) => {
          // 进度就地存下来：手机随时刷新都能看到「拉到哪一步」，而不是只知道在跑。
          prepareNote = note
          notify()
        })
        prepareNote = result.note
        prepareDeps = result.deps ?? ''
        if (!result.ready) prepareFailedAt = Date.now()
      } catch (error) {
        prepareNote = error instanceof Error ? error.message : String(error)
        prepareFailedAt = Date.now()
      } finally {
        preparing = null
        notify()
      }
    })()
  }

  const readState = (): EvolveState => {
    const root = rootOf()
    // 没有源码树时自动拉一份：手机端不该还需要回电脑上配置。
    if (!root) kickPrepare()
    const stateFile = stateFileOf()
    const raw = stateFile ? asRecord(readJsonFile(stateFile)) : {}
    const outDir = stateFile ? dirname(stateFile) : ''
    const entries = Object.values(asRecord(raw['candidates'])).map(asRecord)
    const candidates: EvolveCandidateView[] = entries
      .map((entry) => {
        const status = String(entry['status'] ?? '')
        const gate = asRecord(entry['gate'])
        const guard = asRecord(entry['guard'])
        const blocks = Array.isArray(guard['blocks']) ? guard['blocks'] : []
        const id = String(entry['id'] ?? '')
        // 五节报告（report.json）在复核阶段写出，里面同时含素材来源、对比、特异性题、预期效果。
        // 还没有报告时退回从 gate.json / specificity.json 各自取——手机不该因为没到那一步就一片空白。
        const view = viewOfReport(outDir, id)
        const stage = stagesOf(status)
        const escalation = escalationOf(entry['escalation'])
        return {
          id,
          title: String(entry['title'] ?? '').slice(0, 200),
          layer: String(entry['layer'] ?? 'code'),
          status,
          signalId: String(entry['signalId'] ?? ''),
          tree: String(entry['tree'] ?? ''),
          updatedAt: String(entry['updatedAt'] ?? ''),
          gateVerdict: String(gate['verdict'] ?? ''),
          gateReason: String(gate['reason'] ?? '').slice(0, 300),
          healthVerified: gate['healthVerified'] === true,
          guardBlocks: blocks.map((item) => String(item).slice(0, 200)),
          compare: view.compare ?? compareOf(String(gate['file'] ?? '')),
          specific: view.specific ?? specificOf(outDir, id),
          sources: view.sources,
          effect: view.effect,
          escalation,
          // 这一行只说已经发生的事：没跑过就说没跑，不再替脚本保证「会继续」。
          // stale：记录写着 running，但扩题目录早就不动了——进程断了，不能继续显示「正在跑」。
          holdHint: holdHintOf(String(gate['verdict'] ?? ''), escalation, {
            stale: escalationIsStale(outDir, id, escalation),
          }),
          // 分支名以脚本写入的为凭（新候选是 `pilot-YYYYMMDD`）；老候选（脚本改造前建的）按旧规则补。
          branch: String(entry['branch'] ?? `evolve/${id}`),
          commit: String(entry['commit'] ?? ''),
          baseCommit: String(entry['baseCommit'] ?? ''),
          stages: stage.stages,
          stageIndex: stage.index,
          mergeCommit: String(entry['mergeCommit'] ?? ''),
          releasedVersion: String(entry['releasedVersion'] ?? ''),
          canMerge: MERGEABLE.includes(status),
          // 发布必须先合并；规则层没有门禁，代码层必须是 accept 且健康步骤没被跳过。
          canPublish:
            status === 'merged' &&
            (String(entry['layer'] ?? 'code') === 'rule' ||
              (String(gate['verdict'] ?? '') === 'accept' && gate['healthVerified'] === true)),
          canRevert: REVERTABLE.includes(status),
          canWrite: WRITABLE.includes(status),
          canContinue: WRITABLE.includes(status),
        }
      })
      .filter((item) => item.id)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return {
      available: Boolean(root),
      root,
      source: {
        ready: Boolean(root),
        note: prepareNote || (preparing ? '正在准备自升级源码…' : ''),
        deps: prepareDeps,
      },
      running,
      pipeline,
      lastRun: lastRun ? { ...lastRun, tail: [...tail] } : null,
      candidates: candidates.slice(0, 20),
      versions: listVersions(),
      baselines: listBaselines(),
      worktree: worktreeState(),
    }
  }

  /**
   * 版本对照表：直接读入库文件 `pilot/docs/evolve-versions.md`。
   *
   * 不在这里重算一遍“这次改得怎么样”：那是发布那一刻写下的判据，重算只能得到今天的样子，
   * 而不是当时的结论。表格的列顺序由 evolve-report.mjs 的 LEDGER_HEADER 决定，
   * 改那边就要改这里的下标（表头只认列数，不认位置）。
   */
  const listVersions = (): EvolveVersionView[] => {
    const repo = rootOf()
    if (!repo) return []
    let text = ''
    try {
      text = readFileSync(join(repo, 'pilot', 'docs', 'evolve-versions.md'), 'utf8')
    } catch {
      return []
    }
    const rows: EvolveVersionView[] = []
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('| ') || line.startsWith('| 版本') || line.startsWith('| ---')) continue
      const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
      if (cells.length < 7) continue
      rows.push({
        version: cells[0] ?? '',
        date: cells[1] ?? '',
        candidateId: cells[2] ?? '',
        title: cells[3] ?? '',
        general: cells[4] ?? '',
        specific: cells[5] ?? '',
        revert: cells[6] ?? '',
        note: cells[7] ?? '',
      })
    }
    // 新版本在前：手机上打开就看最新一条，不用往下滑。
    return rows.reverse().slice(0, 50)
  }

  /**
   * 对比评分：直接读 gate 报告里的 comparison。
   *
   * 只取「通过率前后 + 哪几题翻盘/回退」：阈值、样本数、置信度由脚本在判决时自己消化，
   * 人看的是结论而不是参数。gate 报告可能很大（逐题轨迹），所以只看两张表。
   */
  const compareOf = (gateFile: string): EvolveCompareView | null => {
    if (!gateFile) return null
    const report = asRecord(readJsonFile(gateFile))
    const comparison = asRecord(report['comparison'])
    if (!Object.keys(comparison).length) return null
    const before = asRecord(comparison['baseline'])
    const after = asRecord(comparison['candidate'])
    const rate = (item: Record<string, unknown>): number => {
      const value = Number(item['validPassRate'] ?? item['passRate'] ?? 0)
      return Number.isFinite(value) ? value : 0
    }
    const names = (list: unknown): string[] =>
      (Array.isArray(list) ? list : []).map((item) => String(asRecord(item)['task'] ?? '')).filter(Boolean).slice(0, 8)
    return {
      suite: String(comparison['suite'] ?? ''),
      beforeRate: rate(before),
      afterRate: rate(after),
      gained: names(comparison['gained']),
      regressed: names(comparison['regressed']),
      verdict: String(report['verdict'] ?? ''),
    }
  }

  /**
   * 特异性题：读 `candidates/<id>/specificity.json`（guard 一过就会写，不烧 token）。
   * 这份文件不存在时返回 null，而不是 0/0 —— 手机要能区分「没跑」与「一道都没证明」。
   */
  const specificOf = (outDir: string, id: string): EvolveSpecificView | null => {
    if (!outDir || !id) return null
    const report = asRecord(readJsonFile(join(outDir, 'candidates', id, 'specificity.json')))
    const items = Array.isArray(report['items']) ? report['items'].map(asRecord) : []
    if (items.length === 0) return null
    const titleOf = (item: Record<string, unknown>): string => String(item['title'] ?? '').slice(0, 120)
    return {
      total: Number(report['total'] ?? items.length) || items.length,
      passed: Number(report['passed'] ?? 0) || 0,
      proven: items.filter((item) => item['discriminating'] === true).map(titleOf).filter(Boolean).slice(0, 6),
      failed: items
        .filter((item) => item['hard'] === true && item['candidate'] !== true)
        .map(titleOf)
        .filter(Boolean)
        .slice(0, 6),
    }
  }

  /**
   * 五节报告：`candidates/<id>/report.json`（复核阶段由 evolve-report.mjs 写出）。
   * 一份文件同时包含素材来源、对比评分、特异性题、预期效果，所以优先读它；
   * 没有时返回空值，调用方退回自己拼。
   */
  const viewOfReport = (
    outDir: string,
    id: string,
  ): {
    sources: EvolveSourceView[]
    effect: string
    compare: EvolveCompareView | null
    specific: EvolveSpecificView | null
  } => {
    const empty = { sources: [] as EvolveSourceView[], effect: '', compare: null, specific: null }
    if (!outDir || !id) return empty
    const report = asRecord(readJsonFile(join(outDir, 'candidates', id, 'report.json')))
    if (!Object.keys(report).length) return empty
    const sources = (Array.isArray(report['sources']) ? report['sources'] : []).map((item) => {
      const row = asRecord(item)
      const samples = (Array.isArray(row['samples']) ? row['samples'] : [])
        .map((sample) => {
          const one = asRecord(sample)
          const path = String(one['path'] ?? '')
          const line = Number(one['line'] ?? 0)
          const url = String(one['url'] ?? '')
          const at = String(one['at'] ?? '')
          if (path) return line > 0 ? `${path}:${line}` : path
          if (url) return url.slice(0, 120)
          // 没有路径的外部题库条目：`label` 是题号/题名，比时间戳更像「来源」。
          const label = String(one['label'] ?? '').trim()
          if (label) return label.slice(0, 80)
          return at.slice(0, 40)
        })
        .filter(Boolean)
        .slice(0, 3)
      return {
        label: String(row['label'] ?? '').slice(0, 80),
        detail: String(row['detail'] ?? '').slice(0, 200),
        samples,
      }
    })
    const comparison = asRecord(report['comparison'])
    const effect = asRecord(report['effect'])
    const specific = asRecord(report['specific'])
    const list = (value: unknown): string[] =>
      (Array.isArray(value) ? value : [])
        .map((item) => (typeof item === 'string' ? item : String(asRecord(item)['title'] ?? asRecord(item)['task'] ?? '')))
        .filter(Boolean)
        .slice(0, 6)
    return {
      sources: sources.filter((item) => item.label),
      effect: String(effect['text'] ?? '').slice(0, 300),
      compare: Object.keys(comparison).length
        ? {
            suite: String(comparison['suite'] ?? ''),
            beforeRate: Number(comparison['beforeRate'] ?? 0) || 0,
            afterRate: Number(comparison['afterRate'] ?? 0) || 0,
            gained: list(comparison['gained']),
            regressed: list(comparison['regressed']),
            verdict: String(report['conclusion'] ?? ''),
          }
        : null,
      specific: Object.keys(specific).length
        ? {
            total: Number(specific['total'] ?? 0) || 0,
            passed: Number(specific['passed'] ?? 0) || 0,
            proven: list(specific['proven']),
            failed: list(specific['failed']),
          }
        : null,
    }
  }

  /**
   * `git status` 只看已跟踪与未跟踪的文件名，不读文件内容。
   * 查不到（不是仓库、git 不在 PATH）时返回 clean：那是「不知道」，
   * 把它当成脏会让手机永远点不了合并，而脚本自己会在 merge 时再拦一次。
   */
  const stashesOf = (repo: string): string[] => {
    const result = spawnSync('git', ['stash', 'list', '-n', '3', '--format=%gd %s'], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 10_000,
    })
    if (result.status !== 0) return []
    return String(result.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 3)
  }

  const worktreeState = (): EvolveState['worktree'] => {
    const repo = rootOf()
    if (!repo) return { clean: true, dirty: [], stashes: [] }
    const result = spawnSync('git', ['status', '--porcelain=v1', '-uall'], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 10_000,
    })
    if (result.status !== 0) return { clean: true, dirty: [], stashes: [] }
    const dirty = String(result.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    return { clean: dirty.length === 0, dirty: dirty.slice(0, 8), stashes: stashesOf(repo) }
  }

  /**
   * 找可用的基线 summary。只看 `tmp/evolve` 下的文件，不猜口径：
   * 一份 summary 自己写的 suite / repeat / 任务数原样展示，repeat<3 的标为不可用
   * （`evolve-bench --compare` 对样本不足一律判 hold，选了也没用）。
   */
  const listBaselines = (): EvolveBaselineView[] => {
    const repo = rootOf()
    if (!repo) return []
    const base = join(repo, 'tmp', 'evolve')
    const found: EvolveBaselineView[] = []
    const walk = (dir: string, depth: number): void => {
      if (depth > 4) return
      let entries: Dirent[] = []
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          // 候选树的 summary 是候选自己，不是基线。
          if (entry.name === 'worktrees' || entry.name === 'loop') continue
          walk(full, depth + 1)
          continue
        }
        if (entry.name !== 'summary.json') continue
        const summary = asRecord(readJsonFile(full))
        const repeat = Number(summary['repeat'] ?? 0)
        const tasks = Array.isArray(summary['perTask']) ? (summary['perTask'] as unknown[]).length : 0
        if (tasks === 0) continue
        found.push({
          path: full,
          label: String(summary['suite'] ?? '未知')
            .concat(` / repeat ${repeat || '?'} / ${tasks} 题`),
          suite: String(summary['suite'] ?? ''),
          repeat,
          tasks,
          // summary 里没有 `at`：evolve-bench 写的是 finishedAt / startedAt。
          at: String(summary['finishedAt'] ?? summary['startedAt'] ?? ''),
          usable: repeat >= MIN_REPEAT,
        })
      }
    }
    walk(base, 0)
    // 新基线优先：`at` 缺失的旧文件按路径排在后面。
    found.sort((a, b) => b.at.localeCompare(a.at))
    return found.slice(0, 8)
  }

  const candidateOf = (state: EvolveState, id: string): EvolveCandidateView => {
    const found = state.candidates.find((item) => item.id === id)
    if (!found) throw new Error(`没有这个候选：${id}`)
    return found
  }

  /**
   * 挑一份基线：给了路径就用它（已存在才算，否则报错而不是静默回退），
   * 没给就取最新一份 repeat ≥ 3 的。手机不需要懂「口径」也能跑对。
   */
  const pickBaseline = (explicit: string): string => {
    const wanted = explicit.trim()
    if (wanted) {
      const full = resolve(rootOf() || '.', wanted)
      if (!existsSync(full)) throw new Error(`基线不存在：${wanted}`)
      return full
    }
    const usable = listBaselines().filter((item) => item.usable)
    return usable[0]?.path ?? ''
  }

  // -------------------------------------------------------------------------
  // 一键流水线：点「开始」之后的事全在这里，用户只看节点进度与一封邮件
  // -------------------------------------------------------------------------

  /**
   * 最后几行输出：失败时给用户一句能看懂的因，而不是几千行日志。
   *
   * 取 6 行而不是 3：脚本失败时的最后几行是「原因 + 先修哪一步」两行成对出现的
   * （例如「候选树不在了」+「先跑 restore」），只截 3 行会把修复指引切掉，
   * 面板上就剩一句「找不到 bin/pilot.js」，看着像判分器坏了。
   */
  const lastLines = (output: string, count = 6): string =>
    output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-count)
      .join('；')

  /** 每推进一步就广播一次：客户端与 App 读的是同一份 pipeline，不各写一套进度。 */
  const setPhase = (
    phase: EvolvePipelineView['phase'],
    note: string,
    candidateId = '',
    sources?: EvolveSourceView[],
  ): void => {
    pipeline = {
      phase,
      note,
      candidateId: candidateId || (pipeline?.candidateId ?? ''),
      startedAt: pipeline?.startedAt || new Date().toISOString(),
      sources: sources ?? pipeline?.sources ?? [],
      stages: pipelineStages(
        phase,
        candidateId || (pipeline?.candidateId ?? ''),
        pipeline?.stages,
      ),
    }
    notify()
  }

  /** signals.json → 「素材来源」：哪一类、几条、样本是什么。 */
  const readSignalSources = (): EvolveSourceView[] => {
    const file = join(rootOf(), 'tmp', 'evolve', 'loop', 'latest-signals.json')
    const data = asRecord(readJsonFile(file))
    const signals = Array.isArray(data['signals']) ? data['signals'].map(asRecord) : []
    const byKind = new Map<string, { count: number; samples: string[] }>()
    for (const signal of signals) {
      const kind = String(signal['kind'] ?? '')
      if (!kind) continue
      const entry = byKind.get(kind) ?? { count: 0, samples: [] }
      entry.count += Number(signal['count'] ?? 1) || 1
      const title = String(signal['title'] ?? '')
      if (title && entry.samples.length < 3) entry.samples.push(title)
      byKind.set(kind, entry)
    }
    // 素材按「多少条」排序：用户想知道这轮主要看什么，而不是枚举表的顺序。
    return [...byKind.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 8)
      .map(([kind, entry]) => ({
        label: SOURCE_LABELS[kind] ?? kind,
        detail: `${entry.count} 条候选素材`,
        samples: entry.samples,
      }))
  }

  /**
   * 让 Pilot 在候选树里写改动的提示语。
   * 与手机上点「写改动」用的是同一份约束：脚本还会再拦一遍，越权改动让整轮作废。
   */
  const writePrompt = (candidate: EvolveCandidateView): string =>
    [
      `这是一次自升级候选（候选 ${candidate.id}）的工作树，请你按工单改代码。`,
      `工单：${join(rootOf(), 'tmp', 'evolve', 'loop', 'candidates', candidate.id)}`,
      candidate.title ? `要解决的问题：${candidate.title}` : '',
      '',
      '硬约束（脚本会再拦一遍，越权改动会让整轮作废）：',
      '1. 最多改 3 个文件、合计不超过 200 行；只做能解决这个问题的改动。',
      '2. 不碰判分器与题库（evolve-bench.mjs / evolve-loop.mjs / agent-bench*）、权限、更新通道、发布脚本、密钥、已有测试。',
      '3. 改完必须让该目录下的 pnpm typecheck 与相关测试通过，失败就修到通过。',
      '',
      '完成后在回复里说明改了哪几个文件、为什么这样改。不需要自己合并或发布：客户端上会确认。',
    ]
      .filter((line) => line !== '')
      .join('\n')

  /**
   * 候选树里有没有改动：未提交的、或已经提交到候选分支的都算。
   *
   * 只数 `git status` 会误判：写改动的会话自己 commit 过，工作区就是干净的，
   * 那一步会被当成「没改动」直接中止，而实际上分支上已经有东西可判了。
   */
  const candidateHasChanges = (tree: string, baseCommit = ''): boolean => {
    if (!tree || !existsSync(tree)) return false
    const run = (args: string[]): { ok: boolean; out: string } => {
      const result = spawnSync('git', args, { cwd: tree, encoding: 'utf8', timeout: 20_000 })
      return { ok: result.status === 0, out: String(result.stdout ?? '').trim() }
    }
    const dirty = run(['status', '--porcelain=v1', '-uall'])
    if (dirty.ok && dirty.out.length > 0) return true
    const base = baseCommit.trim()
    if (!base) return false
    const committed = run(['diff', '--name-only', `${base}..HEAD`])
    return committed.ok && committed.out.length > 0
  }

  /** 「判定优劣」那一小时的进度定时器：只能有一个，且每一步收尾必须停。 */
  let judgeTicker: ReturnType<typeof setInterval> | null = null
  const stopJudgeTicker = (): void => {
    if (judgeTicker) {
      clearInterval(judgeTicker)
      judgeTicker = null
    }
  }

  /**
   * 判定这一步为什么失败：环境问题值得自动重试，候选被否不值得。
   *
   * 脚本把分类写在 stderr 的最后几行（「题库这一关没跑成（tree）：…」），
   * 这里只认那几句话，读不出就当未知——宁可把原样交给用户，也不盲重试。
   */
  const classifyJudgeFailure = (output: string): 'env' | 'bench' | 'infra' | 'unknown' => {
    const text = String(output ?? '')
    if (/题库这一关没跑成（tree）|题库这一关没跑成（deps）|不是 Pilot 源码树|候选树不完整|候选树目录不在了|依赖不完整/.test(text)) {
      return 'env'
    }
    // 凭据/配额坏了与候选代码无关，也不该拿到一次「修树重试」：修完 Key 再点开始就行。
    if (/题库这一关没跑成（infra）|rejected the API key|没有模型 Key|未配置模型/.test(text)) return 'infra'
    if (/题库这一关没跑成（bench）|没有 summary\.json/.test(text)) return 'bench'
    return 'unknown'
  }

  /**
   * 点「开始」后跑完的整条链路：收集素材 → 排提案 → 隔离候选 → 写改动 → 判定优劣。
   *
   * 每一步只写 `pipeline.phase + note` 并广播，因此客户端与 App 看到的进度完全一致；
   * 跑完（不论成败）都会发一条 `notice`，由邮件层按 `evolve.ready` 发信。
   * IPC 不等这个 Promise：点一下就开始，进度靠 `evolve.changed` 推。
   */
  const runPipeline = async (): Promise<void> => {
    if (running) throw new Error(`正在跑「${running}」，等它跑完再点开始`)
    if (!deps.startSession || !deps.waitSession) {
      throw new Error('这台电脑还不能自动写改动：请在电脑上打开 Pilot 再点开始')
    }
    running = 'pipeline'
    pipeline = null
    setPhase('collecting', '正在收集素材：会话执行记录、反思、复盘、升级记录、自检内视与源码…')
    const finish = (level: 'info' | 'warn', message: string): void => {
      deps.publish({
        type: 'notice',
        level,
        topic: 'evolve',
        notifyEvent: level === 'info' ? 'evolve.ready' : null,
        message,
      })
    }
    try {
      const observed = await runForeground(['observe'])
      if (observed.code !== 0) {
        throw new Error(`收集素材失败（退出码 ${observed.code}）：${lastLines(observed.output)}`)
      }
      const sources = readSignalSources()
      setPhase(
        'writing',
        sources.length
          ? `素材来自：${sources.map((item) => item.label).join('、')}；正在排提案并隔离候选…`
          : '这轮没有找到值得改的素材，先建一个候选看看到底缺什么…',
        '',
        sources,
      )

      // `auto` 不带 --patch 时会停在「候选树已建好、还没有改动」，正是我们要的中间态。
      const started = await runForeground(['auto'])
      if (started.code !== 0) {
        throw new Error(`排提案或隔离候选失败（退出码 ${started.code}）：${lastLines(started.output)}`)
      }
      const afterStart = readState()
      const candidate = afterStart.candidates.find((item) =>
        ['planned', 'started', 'guarded'].includes(item.status),
      )
      if (!candidate) {
        throw new Error(`没能建出候选：${lastLines(started.output)}`)
      }
      setPhase(
        'writing',
        `候选已落在 ${candidate.branch || `evolve/${candidate.id}`} 分支，正在让 Pilot 写改动…`,
        candidate.id,
      )
      if (deps.addWorkspace) await deps.addWorkspace(candidate.tree)
      const session = await deps.startSession(candidate.tree, writePrompt(candidate))
      const waited = await deps.waitSession(session.sessionId)
      if (!waited.ok) throw new Error(`写改动没有完成：${waited.note}`)
      if (!candidateHasChanges(candidate.tree, candidate.baseCommit)) {
        throw new Error('写改动结束了，但候选树里没有变化：这轮不适合自动改，已留着一个空分支等你查看')
      }

      setPhase('judging', '改动写完了，正在跑闸门与题库判定优劣（这一步最久）…', candidate.id)
      // 这一关一小时不奇怪：每题一行进度写在 progress.json 里，这里定时翻成一句人话，
      // 面板上才看得出「在动」而不是卡住。先停后起，绝不让两个定时器同时往同一个相位写。
      stopJudgeTicker()
      judgeTicker = setInterval(() => {
        const repo = rootOf()
        const line = repo ? judgeProgressText(join(repo, 'tmp', 'evolve', 'loop')) : ''
        if (line) setPhase('judging', line, candidate.id)
      }, 15_000)
      const args = ['auto', '--id', candidate.id, '--confirm-bench']
      const baseline = pickBaseline('')
      if (baseline) args.push('--baseline', baseline)
      let judged: { code: number; output: string }
      try {
        judged = await runForeground(args)
        // 环境类失败（候选树被剪、依赖链断了）重试一次就好：不该让人点一次「开始」白跑几十分钟。
        // 只有候选真的被否、或者题库自己没写出结果时，才交给用户看。重试要花钱，所以只重试一次。
        if (judged.code !== 0 && classifyJudgeFailure(judged.output) === 'env') {
          setPhase('judging', '判定这一步因环境问题中断了，正在自动修候选树并重试一次…', candidate.id)
          await runForeground(['restore', '--id', candidate.id])
          judged = await runForeground(args)
        }
      } finally {
        stopJudgeTicker()
      }
      const settled = readState().candidates.find((item) => item.id === candidate.id)
      // hold（平手）是合法结论，不是失败：脚本自己的约定是「reject 与 hold 都不算本动作失败」，
      // 退出码 3 就是 hold。以前这里把 code!==0 一律当失败抛出去，于是一判平手整条流水线
      // 就停在「判定失败（退出码 3）」，而面板上还写着「会继续加题」——承诺永远不兑现。
      const heldNotFailed = judged.code === 3
      if (judged.code !== 0 && !heldNotFailed) {
        const kind = classifyJudgeFailure(judged.output)
        const lead =
          kind === 'env'
            ? '判定这一步卡在环境的候选树/依赖上，自动修复后仍然没跑成，这次候选已保留、不会丢'
            : kind === 'infra'
              ? '模型凭据或配额不可用（与候选代码无关）：在设置里修好 Key 后重跑这一轮'
              : kind === 'bench'
                ? '题库自己没跑出结果（不是候选的错），修好题库后可在客户端点「继续」重跑这一步'
                : '判定失败'
        throw new Error(`${lead}（退出码 ${judged.code}）：${lastLines(judged.output, 4)}`)
      }
      if (!settled || ['rejected', 'abandoned'].includes(settled.status)) {
        setPhase(
          'failed',
          `判定没通过，候选 ${candidate.branch || candidate.id} 分支已保留供查看`,
          candidate.id,
        )
        finish('warn', `自升级候选 ${candidate.id} 未通过判定：${settled?.gateReason || '见客户端详情'}`)
        return
      }
      setPhase(
        'waiting',
        heldNotFailed
          ? `候选 ${settled.branch || settled.id} 判平手（不分高低，不发布也不算失败）：${settled.holdHint || '见详情'}`
          : `候选已落在 ${settled.branch || `evolve/${settled.id}`} 分支，等你发布或取消`,
        settled.id,
      )
      finish(
        heldNotFailed ? 'warn' : 'info',
        [
          heldNotFailed
            ? `自升级候选 ${settled.id} 未分出高低（平手），分支已保留：你仍可发布，或取消。`
            : `自升级候选 ${settled.id} 已跑完，等你发布或取消。`,
          heldNotFailed && settled.holdHint ? settled.holdHint : '',
          heldNotFailed && settled.escalation?.stop ? `扩题停在哪：${settled.escalation.stop}` : '',
          settled.title ? `提案：${settled.title}` : '',
          `分支：${settled.branch || `evolve/${settled.id}`}`,
          settled.compare
            ? `对比：旧版通过率 ${Math.round(settled.compare.beforeRate * 100)}% → 新版 ${Math.round(settled.compare.afterRate * 100)}%`
            : '',
          settled.effect ? `预期效果：${settled.effect}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      )
    } catch (error) {
      setPhase('failed', error instanceof Error ? error.message : String(error))
      finish('warn', `自升级这一轮没跑完：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      running = ''
      notify()
    }
  }

  const action = async (
    name: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    if (!rootOf()) {
      // 源码不在就先自己拉，并把「正在做」告诉手机：不能只回一句「找不到」。
      kickPrepare()
      throw new Error(
        '这台电脑正在自动准备自升级源码（第一次要几分钟，从官方地址拉），准备好后按钮会自动可用',
      )
    }
    switch (name) {
      // 点「开始」：整条链路自己跑完（收集 → 提案 → 候选 → 写改动 → 判定），
      // 不等 IPC（要跑几十分钟）：进度靠 evolve.changed 推，跑完发一封邮件。
      case 'pipeline': {
        if (running) throw new Error(`正在跑「${running}」，等它跑完再点开始`)
        void runPipeline().catch((error: unknown) => {
          console.error('[pilot] 自升级流水线异常：', error)
        })
        notify()
        return { started: true }
      }
      // 走一整圈：观察 → 工单 → 隔离候选 → 闸门；没有改动时停在候选树等 Patch。
      case 'start': {
        const args = ['auto']
        const id = String(params['id'] ?? '').trim()
        if (id) args.push('--id', id.slice(0, 80))
        const signal = String(params['signal'] ?? '').trim()
        if (signal) args.push('--signal', signal.slice(0, 80))
        const patch = String(params['patch'] ?? '').trim()
        if (patch) args.push('--patch', patch.slice(0, 2_000))
        const suite = String(params['suite'] ?? '').trim()
        if (suite) args.push('--suite', suite.slice(0, 40))
        const repeat = Number(params['repeat'] ?? 0)
        if (repeat >= 3) args.push('--repeat', String(Math.min(repeat, 10)))
        // 题库默认就跑：人只需要知道「改了之后比现在强多少」，判高低所需的样本量
        // 与题库大小由脚本自己决定并自己扩充，不该变成手机上的两个旋钮。
        // 只有显式 bench:false（「只建候选，省 token」）才停在 guarded。
        // 基线只负责「用哪份」：电脑上一份可用基线都没有时不拦，由脚本用候选的干净基线树
        // 现跑一份同口径的。
        if (params['bench'] !== false) {
          const baseline = pickBaseline(String(params['baseline'] ?? ''))
          args.push('--confirm-bench')
          if (baseline) args.push('--baseline', baseline)
        } else if (String(params['baseline'] ?? '').trim()) {
          args.push('--baseline', pickBaseline(String(params['baseline'] ?? '')) ?? '')
        }
        return runBackground('start', args.filter(Boolean))
      }
      // 平手才允许扩题：拿更高分辨率的尺子把「不分高低」变成结论，不改已判过的结论。
      case 'escalate': {
        const id = String(params['id'] ?? '').trim()
        const args = ['escalate', '--id', id]
        // 不给基线也不拦：脚本会用候选的基线树现跑一份同口径的。
        const baseline = pickBaseline(String(params['baseline'] ?? ''))
        if (baseline) args.push('--baseline', baseline)
        const tree = String(params['baselineTree'] ?? '').trim()
        if (tree) args.push('--baseline-tree', tree.slice(0, 1_000))
        return runBackground('escalate', args)
      }
      // 让 Pilot 在候选树里写改动：与自检修复一样，是一条普通会话，人在手机上也能看。
      case 'writePatch': {
        if (!deps.startSession || !deps.addWorkspace) {
          throw new Error('这台电脑不支持从手机发起候选改动会话')
        }
        const state = readState()
        const candidate = candidateOf(state, String(params['id'] ?? '').trim())
        if (!candidate.tree || !existsSync(candidate.tree)) {
          throw new Error('候选树不在了：先 clean 掉这个候选再重跑')
        }
        await deps.addWorkspace(candidate.tree)
        const limit = `候选 ${candidate.id}`
        const session = await deps.startSession(
          candidate.tree,
          [
            `这是一次自升级候选（${limit}）的工作树，请你按工单改代码。`,
            `工单：${join(rootOf(), 'tmp', 'evolve', 'loop', 'candidates', candidate.id)}`,
            candidate.title ? `要解决的问题：${candidate.title}` : '',
            '',
            '硬约束（脚本会再拦一遍，越权改动会让整轮作废）：',
            '1. 最多改 3 个文件、合计不超过 200 行；只做能解决这个问题的改动。',
            '2. 不碰判分器与题库（evolve-bench.mjs / evolve-loop.mjs / agent-bench*）、权限、更新通道、发布脚本、密钥、已有测试。',
            '3. 改完必须让该目录下的 pnpm typecheck 与相关测试通过，失败就修到通过。',
            '',
            '完成后在回复里说明改了哪几个文件、为什么这样改。不需要自己合并或发布：手机上会确认。',
          ]
            .filter((line) => line !== '')
            .join('\n'),
        )
        return { sessionId: session.sessionId, candidateId: candidate.id, tree: candidate.tree }
      }
      // 把候选树的改动导成一份 diff，再续跑 auto：手机只需要点一次。
      case 'applyPatch': {
        const state = readState()
        const candidate = candidateOf(state, String(params['id'] ?? '').trim())
        const { mkdirSync, writeFileSync } = await import('node:fs')
        const { spawnSync } = await import('node:child_process')
        const patchDir = join(rootOf(), 'tmp', 'evolve', 'patches')
        mkdirSync(patchDir, { recursive: true })
        const patchFile = join(patchDir, `${candidate.id}.diff`)
        const staged = spawnSync('git', ['add', '-A'], { cwd: candidate.tree, encoding: 'utf8' })
        if (staged.status !== 0) throw new Error(`暂存候选改动失败：${staged.stderr ?? ''}`)
        const diff = spawnSync('git', ['diff', '--cached', 'HEAD'], {
          cwd: candidate.tree,
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024,
        })
        if (diff.status !== 0) throw new Error(`导出改动失败：${diff.stderr ?? ''}`)
        if (!String(diff.stdout ?? '').trim()) throw new Error('候选树没有任何改动，先让 Pilot 写改动')
        writeFileSync(patchFile, String(diff.stdout), 'utf8')
        // 接着跑闸门。代码层候选要题库才能判高低：与 start 一样默认跑，
        // 人点一次之后直到「可合并」不该再需要点第二次。
        const args = ['auto', '--id', candidate.id, '--patch', patchFile]
        const suite = String(params['suite'] ?? '').trim()
        if (suite) args.push('--suite', suite.slice(0, 40))
        const repeat = Number(params['repeat'] ?? 0)
        if (repeat >= 3) args.push('--repeat', String(Math.min(repeat, 10)))
        if (params['bench'] !== false) {
          args.push('--confirm-bench')
          const baseline = pickBaseline(String(params['baseline'] ?? ''))
          if (baseline) args.push('--baseline', baseline)
        }
        return runBackground('start', args)
      }
      // 继续跑：同一个候选补完 guard →（可选题库）→ review。与 start 的差别只是不再新建候选。
      case 'continue': {
        const id = String(params['id'] ?? '').trim()
        if (!id) throw new Error('继续跑需要指定候选 id')
        const args = ['auto', '--id', id]
        const suite = String(params['suite'] ?? '').trim()
        if (suite) args.push('--suite', suite.slice(0, 40))
        const repeat = Number(params['repeat'] ?? 0)
        if (repeat >= 3) args.push('--repeat', String(Math.min(repeat, 10)))
        if (params['bench'] !== false) {
          args.push('--confirm-bench')
          const baseline = pickBaseline(String(params['baseline'] ?? ''))
          if (baseline) args.push('--baseline', baseline)
        }
        return runBackground('continue', args)
      }
      /**
       * 主工作区有未提交改动时，手机不把人赶回电脑。
       *
       * 脚本的 merge / publish / revert 都会因为「脏」exit 2：候选改动会和未提交改动混进
       * 同一个提交，回退时分不开。这条 action 让面板在同一个弹窗里把这件事处理掉：
       * stash 先挪开（可恢复）、commit 收成一个提交、pop 放回来。
       */
      case 'worktree': {
        const repo = rootOf()
        const mode = String(params['mode'] ?? '').trim()
        const git = (args: string[]): { code: number; out: string } => {
          const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 60_000 })
          const out = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
          return { code: result.status ?? 1, out: out.slice(0, 400) }
        }
        if (mode === 'stash') {
          const before = worktreeState()
          if (before.clean) return { mode, changed: 0, stash: '', stashes: before.stashes }
          const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ')
          const result = git(['stash', 'push', '-u', '-m', `pilot: 手机上暂存 ${stamp}`])
          if (result.code !== 0) throw new Error(`暂存失败：${result.out}`)
          const stashes = stashesOf(repo)
          notify()
          return { mode, changed: before.dirty.length, stash: stashes[0] ?? '', stashes }
        }
        if (mode === 'commit') {
          // 提交消息只接受一行短文本：换行会把参数拆成两条命令，`-` 开头会被 git 当成选项。
          const raw = String(params['message'] ?? '')
            .replace(/[\r\n]+/g, ' ')
            .replace(/^-+/, '')
            .trim()
            .slice(0, 200)
          const message = raw || 'pilot: 手机上提交主工作区的未提交改动'
          const staged = git(['add', '-A'])
          if (staged.code !== 0) throw new Error(`暂存改动失败：${staged.out}`)
          const result = git(['commit', '-m', message])
          if (result.code !== 0) throw new Error(`提交失败：${result.out}`)
          notify()
          return { mode, message, out: result.out }
        }
        if (mode === 'pop') {
          const result = git(['stash', 'pop'])
          if (result.code !== 0) {
            // pop 冲突时 stash 不会被删：把「东西没丢」说清楚，人去电脑上解冲突就行。
            throw new Error(`恢复暂存时冲突，改动仍在 stash 里（git stash list）：${result.out}`)
          }
          notify()
          return { mode, out: result.out, stashes: stashesOf(repo) }
        }
        throw new Error(`不支持的处理方式：${mode || '(空)'}（只认 stash / commit / pop）`)
      }
      case 'merge': {
        const id = String(params['id'] ?? '').trim()
        const result = await runForeground(['merge', '--id', id])
        notify()
        return result
      }
      // 打包 + 上传是分钟级操作，后台跑；手机看 lastRun.tail。
      // 「发布」是一个按钮：合并与打包发布是一件事，不该让人先点合并再点发布。
      case 'release': {
        const state = readState()
        const id =
          String(params['id'] ?? '').trim() ||
          pipeline?.candidateId ||
          state.candidates.find((item) => item.canMerge || item.canPublish)?.id ||
          ''
        if (!id) {
          throw new Error('这里还没有可发布的候选：先点「开始」跑一轮，等结论出来再发布')
        }
        const candidate = state.candidates.find((item) => item.id === id)
        if (!candidate) throw new Error(`找不到候选 ${id}：它可能已被取消或清理`)
        if (candidate.status !== 'merged' && candidate.status !== 'released') {
          const merged = await runForeground(['merge', '--id', id])
          if (merged.code !== 0) {
            throw new Error(`合并失败（退出码 ${merged.code}）：${lastLines(merged.output)}`)
          }
        }
        setPhase('done', '已合进主分支，正在打包并发布（几分钟到十几分钟）…', id)
        return runBackground('publish', ['publish', '--id', id, '--confirm'])
      }
      case 'publish': {
        const id = String(params['id'] ?? '').trim()
        const args = ['publish', '--id', id]
        // 手机按「发布」就是确认：不给 --confirm 时脚本只打印命令，等于什么都没发生。
        if (params['confirm'] !== false) args.push('--confirm')
        return runBackground('publish', args)
      }
      case 'revert': {
        const id = String(params['id'] ?? '').trim()
        const result = await runForeground(['revert', '--id', id, '--apply'])
        await deps.pruneWorkspaces?.()
        notify()
        return result
      }
      case 'clean': {
        const id = String(params['id'] ?? '').trim()
        const result = await runForeground(['clean', '--id', id])
        await deps.pruneWorkspaces?.()
        notify()
        return result
      }
      // 「取消」：放弃这一轮升级，删掉候选树与 evolve/<id> 分支。
      // 与 clean 的区别是语义与副作用范围：cancel 只动这一条候选，且不会再被发布。
      // 不传 id 时用流水线记下的那个候选：用户点的是一整个轮次，不该再选候选。
      case 'cancel': {
        const state = readState()
        const id =
          String(params['id'] ?? '').trim() ||
          pipeline?.candidateId ||
          state.candidates.find((item) => !['reverted', 'abandoned'].includes(item.status))?.id ||
          ''
        if (!id) {
          pipeline = null
          notify()
          return { cancelled: 'none' }
        }
        const result = await runForeground(['cancel', '--id', id])
        if (result.code !== 0) {
          // 失败不吞：分支和候选树还在原地，人还能继续看、也能在电脑上重试。
          throw new Error(`取消失败（退出码 ${result.code}）：${lastLines(result.output)}`)
        }
        pipeline = null
        await deps.pruneWorkspaces?.()
        notify()
        return result
      }
      default:
        throw new Error(`手机端不支持该自升级操作：${name}`)
    }
  }

  return {
    state: async () => readState(),
    action,
  }
}

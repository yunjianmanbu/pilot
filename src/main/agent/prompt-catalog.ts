// 提示词注册表：把散在各模块里的模型提示词汇总成一份可查看的目录。
//
// 关键设计：**目录不持有文本副本**。static 条目用 getter 读回定义处那个常量，
// 所以「设置里看到的」就是「实际发出去的」；template / runtime 条目在运行期按
// 上下文拼装，目录只登记触发条件、注入项和源码位置，不伪造样例文本。
//
// 新增提示词时的约定：在这里补一条，`id` 一旦发布不要再改（历史按 id 归档）。
import {
  ADVICE_PROTOCOL_LINES,
  buildSystemPrompt,
} from './prompt'
import { PERMISSION_CLASSIFIER_SYSTEM_PROMPT } from './classifier'
import { SUMMARIZE_SYSTEM_PROMPT } from './summarize'
import { EVALUATION_SYSTEM } from './quality'
import { MEMORY_LABEL_LEGEND } from './memory'
import { CONTINUE_PROMPT, PLAN_CONTINUE_PROMPT, continuationPrompt } from './continuation-prompt'
import { CONTINUE_OUTPUT_PROMPT, EMPTY_RESPONSE_PROMPT } from './loop'
import {
  EXPLAINER_SYSTEM,
  GLOBAL_OPTIMIZER_SYSTEM,
  GLOBAL_REVIEWER_SYSTEM,
  META_OPTIMIZER_SYSTEM,
  META_REVIEWER_SYSTEM,
  OPTIMIZER_SYSTEM,
  REFLECTION_SYSTEM,
  REVIEWER_SYSTEM,
} from './evolution'
import { ASSISTANT_SYSTEM_PROMPT } from '../plugins/assistant'
import type { PromptCatalogItem, PromptForm } from '../../shared/prompts'

/** 内部条目：static 条目用 `read` 取全文，其余为 null。 */
interface PromptEntry extends Omit<PromptCatalogItem, 'text'> {
  read: () => string | null
}

const joinLines = (lines: readonly string[]): string => lines.join('\n')

/**
 * 全部提示词，按节点分组。
 *
 * `trigger` 写的是「什么时候会发出去」，不是「它讲了什么」——后者看全文即可。
 */
const ENTRIES: PromptEntry[] = [
  // ── 主循环 ─────────────────────────────────────────────
  {
    id: 'main-system',
    title: '主系统提示词',
    node: '主循环',
    trigger: '每一轮 run 的第一条 system 消息，始终注入',
    source: 'src/main/agent/prompt.ts:136 buildSystemPrompt',
    form: 'template',
    read: () => null,
    inputs: [
      '工作区根目录与顶层结构',
      '项目指令（PILOT.md / AGENTS.md）与用户级全局指令',
      '任务档 / 全局档（profiles）',
      '项目记忆（按价值排序后截断）',
      '当前计划与剩余项',
      '审批模式、自主度与沙箱状态',
      '界面语言（决定思考语种）',
      '本轮是否只读分析请求、是否自我更新请求',
    ],
    note: '按上述上下文拼装成数组再 join，无法固定为一份文本；要看某轮实际内容请用运行日志里该轮的首条 system 消息。',
  },
  {
    id: 'advice-protocol',
    title: '建议协议（评审 / 推荐类回答的约束）',
    node: '主循环',
    trigger: '每轮注入（属于主系统提示词的一部分）',
    source: 'src/main/agent/prompt.ts:126 ADVICE_PROTOCOL_LINES',
    form: 'static',
    read: () => joinLines(ADVICE_PROTOCOL_LINES),
  },
  {
    id: 'memory-legend',
    title: '记忆标签说明',
    node: '主循环',
    trigger: '有项目记忆被注入时，打印在记忆块上方',
    source: 'src/main/agent/memory.ts:30 MEMORY_LABEL_LEGEND',
    form: 'static',
    read: () => MEMORY_LABEL_LEGEND,
  },
  {
    id: 'continue-output',
    title: '输出被截断后的续写指令',
    node: '主循环',
    trigger: '模型回复被输出上限切断时，作为内部消息追加',
    source: 'src/main/agent/loop.ts:77 CONTINUE_OUTPUT_PROMPT',
    form: 'static',
    read: () => CONTINUE_OUTPUT_PROMPT,
  },
  {
    id: 'empty-response',
    title: '空回答重试指令',
    node: '主循环',
    trigger: '某步既无可见文本也无工具调用时',
    source: 'src/main/agent/loop.ts:80 EMPTY_RESPONSE_PROMPT',
    form: 'static',
    read: () => EMPTY_RESPONSE_PROMPT,
  },
  {
    id: 'loop-runtime-reminders',
    title: '步内运行时提醒（停滞收尾 / 进度自检 / 验证催办）',
    node: '主循环',
    trigger: '预算接近上限、连续只读未动手、任务项未验证等条件下注入',
    source: 'src/main/agent/loop.ts:1258-1320',
    form: 'runtime',
    read: () => null,
    inputs: ['已用步数与上限', '连续无进展步数', '连续未写入/未验证步数（drift）', '计划剩余项'],
    note: '文本里带实时数字（步数、drift 计数），因此没有固定全文；每条的实际文案在同一次 run 的消息流里可查。',
  },

  // ── 续跑与续接 ─────────────────────────────────────────
  {
    id: 'continue-prompt',
    title: '继续任务指令',
    node: '续跑与续接',
    trigger: '用户点继续、自动继续、失败/步数撞顶后续跑',
    source: 'src/main/agent/continuation-prompt.ts:50 continuationPrompt',
    form: 'template',
    read: () => null,
    inputs: ['上一轮步数与结束状态', '计划剩余项数', '下一项计划内容'],
    note: `基底文本固定为：${CONTINUE_PROMPT}（末尾按已知进度追加一句）。`,
  },
  {
    id: 'plan-continue-prompt',
    title: '计划续跑指令',
    node: '续跑与续接',
    trigger: '计划还有未完成项、上一轮以计划未收尾结束时',
    source: 'src/main/agent/continuation-prompt.ts:50 continuationPrompt',
    form: 'template',
    read: () => null,
    inputs: ['上一轮步数与结束状态', '计划剩余项数', '下一项计划内容'],
    note: `基底文本固定为：${PLAN_CONTINUE_PROMPT}（末尾按已知进度追加一句）。`,
  },

  // ── 上下文压缩 ─────────────────────────────────────────
  {
    id: 'summarize-system',
    title: '上下文压缩系统提示词',
    node: '上下文压缩',
    trigger: '历史消息超预算需要压成摘要时',
    source: 'src/main/agent/summarize.ts:9 SUMMARIZE_SYSTEM_PROMPT',
    form: 'static',
    read: () => SUMMARIZE_SYSTEM_PROMPT,
  },

  // ── 工具与审批 ─────────────────────────────────────────
  {
    id: 'permission-classifier',
    title: '权限分类器系统提示词',
    node: '工具与审批',
    trigger: '每次需要判定工具调用风险等级时',
    source: 'src/main/agent/classifier.ts:31 PERMISSION_CLASSIFIER_SYSTEM_PROMPT',
    form: 'static',
    read: () => PERMISSION_CLASSIFIER_SYSTEM_PROMPT,
  },

  // ── 子代理 ─────────────────────────────────────────────
  {
    id: 'explore-prompt',
    title: '只读探索子代理提示词',
    node: '子代理',
    trigger: '调用 explore（只读调研）时',
    source: 'src/main/agent/explore.ts:38 buildExplorePrompt',
    form: 'template',
    read: () => null,
    inputs: ['工作区根', '调研问题', '限定路径', '界面语言', '是否完全自主'],
    note: '任务与路径直接拼进文本，没有固定全文。',
  },
  {
    id: 'subagent-prompt',
    title: '通用子代理提示词',
    node: '子代理',
    trigger: '调用 subagent（explore / general / toolsmith）时',
    source: 'src/main/agent/subagent.ts:143 buildPrompt',
    form: 'template',
    read: () => null,
    inputs: ['模式', '工作区根', '任务描述', '限定路径', '是否启用自检', '界面语言'],
  },

  // ── 复盘与质量 ─────────────────────────────────────────
  {
    id: 'review-system',
    title: '代码评审系统提示词',
    node: '复盘与质量',
    trigger: '对工作区发起评审（review）时',
    source: 'src/main/agent/review.ts:648 buildReviewSystemPrompt',
    form: 'template',
    read: () => null,
    inputs: ['评审范围与根目录', '界面语言', '思考语种条款'],
  },
  {
    id: 'quality-evaluation',
    title: '回答质量评分提示词',
    node: '复盘与质量',
    trigger: '对一轮回答打分（质量闸门 / 自评）时',
    source: 'src/main/agent/quality.ts:82 EVALUATION_SYSTEM',
    form: 'static',
    read: () => EVALUATION_SYSTEM,
  },
  {
    id: 'module-check-optimize',
    title: '模块自检优化建议提示词',
    node: '复盘与质量',
    trigger: '模块自检发现风险、需要生成改进建议时',
    source: 'src/shared/module-check.ts:735 buildOptimizePrompt',
    form: 'template',
    read: () => null,
    inputs: ['自检报告', '风险清单'],
  },
  {
    id: 'reflection-system',
    title: '复盘层（反思）系统提示词',
    node: '复盘与质量',
    trigger: '自动复盘 / 手动复盘时',
    source: 'src/main/reflect/prompt.ts:30 buildReflectionSystemPrompt',
    form: 'template',
    read: () => null,
    inputs: ['界面语言（中 / 英两套文本）'],
    note: '中英文各一套固定文本，由参数切换；这里不复制两份正文。',
  },

  // ── 进化 ───────────────────────────────────────────────
  {
    id: 'evolution-optimizer',
    title: '进化：优化器（工作区档）',
    node: '进化',
    trigger: '一轮进化里生成候选工作区 profile 时',
    source: 'src/main/agent/evolution.ts:93 OPTIMIZER_SYSTEM',
    form: 'static',
    read: () => OPTIMIZER_SYSTEM,
  },
  {
    id: 'evolution-reviewer',
    title: '进化：裁判（工作区档）',
    node: '进化',
    trigger: '给工作区候选档打分时',
    source: 'src/main/agent/evolution.ts:115 REVIEWER_SYSTEM',
    form: 'static',
    read: () => REVIEWER_SYSTEM,
  },
  {
    id: 'evolution-global-optimizer',
    title: '进化：优化器（全局档）',
    node: '进化',
    trigger: '跨工作区进化、生成全局候选档时',
    source: 'src/main/agent/evolution.ts:129 GLOBAL_OPTIMIZER_SYSTEM',
    form: 'static',
    read: () => GLOBAL_OPTIMIZER_SYSTEM,
  },
  {
    id: 'evolution-global-reviewer',
    title: '进化：裁判（全局档）',
    node: '进化',
    trigger: '给全局候选档打分时',
    source: 'src/main/agent/evolution.ts:151 GLOBAL_REVIEWER_SYSTEM',
    form: 'static',
    read: () => GLOBAL_REVIEWER_SYSTEM,
  },
  {
    id: 'evolution-explainer',
    title: '进化：变更说明生成',
    node: '进化',
    trigger: '把一次进化改动解释给非技术读者时',
    source: 'src/main/agent/evolution.ts:168 EXPLAINER_SYSTEM',
    form: 'static',
    read: () => EXPLAINER_SYSTEM,
  },
  {
    id: 'evolution-meta-optimizer',
    title: '进化：元优化器（改进这套进化流程本身）',
    node: '进化',
    trigger: '对进化流程自身做优化时',
    source: 'src/main/agent/evolution.ts:198 META_OPTIMIZER_SYSTEM',
    form: 'static',
    read: () => META_OPTIMIZER_SYSTEM,
  },
  {
    id: 'evolution-meta-reviewer',
    title: '进化：元裁判',
    node: '进化',
    trigger: '评审元优化产出时',
    source: 'src/main/agent/evolution.ts:226 META_REVIEWER_SYSTEM',
    form: 'static',
    read: () => META_REVIEWER_SYSTEM,
  },
  {
    id: 'evolution-reflection',
    title: '进化：反思产出（教训 / 规则）',
    node: '进化',
    trigger: '从运行记录里提炼教训与规则时',
    source: 'src/main/agent/evolution.ts:241 REFLECTION_SYSTEM',
    form: 'static',
    read: () => REFLECTION_SYSTEM,
  },

  // ── 插件 ───────────────────────────────────────────────
  {
    id: 'plugin-assistant',
    title: '插件草稿生成系统提示词',
    node: '插件',
    trigger: '在插件面板里用自然语言生成插件时',
    source: 'src/main/plugins/assistant.ts:142 ASSISTANT_SYSTEM_PROMPT',
    form: 'static',
    read: () => ASSISTANT_SYSTEM_PROMPT,
  },

  // ── 超级 Pilot ─────────────────────────────────────────
  {
    id: 'supervisor-prompt',
    title: '超级 Pilot（自主优化）指令',
    node: '超级 Pilot',
    trigger: '自主优化闭环发现值得处理的问题、要开一轮会话时',
    source: 'src/shared/supervisor.ts:734 buildSupervisorPrompt',
    form: 'template',
    read: () => null,
    inputs: ['问题条目（区域、证据、严重度、建议动作）'],
  },
]

/** 目录：静态条目带上当前全文，其余为 null。 */
export function promptCatalog(): PromptCatalogItem[] {
  return ENTRIES.map(({ read, ...rest }) => ({ ...rest, text: read() }))
}

/** 只有能取到定稿全文的条目参与变更历史比对。 */
export function promptSnapshots(): Array<{ id: string; text: string }> {
  const snapshots: Array<{ id: string; text: string }> = []
  for (const entry of ENTRIES) {
    if (entry.form !== 'static') continue
    const text = entry.read()
    if (typeof text === 'string' && text.length > 0) snapshots.push({ id: entry.id, text })
  }
  return snapshots
}

/** 供 UI 显示统计：各形态各有多少条。 */
export function promptFormCounts(): Record<PromptForm, number> {
  const counts: Record<PromptForm, number> = { static: 0, template: 0, runtime: 0 }
  for (const entry of ENTRIES) counts[entry.form] += 1
  return counts
}

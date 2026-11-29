// 提示词目录：所有「发给模型的固定文本」在这一个入口里登记、查看、追踪改动。
//
// 为什么需要它：提示词原来散在十几个模块里（主循环的内部提醒、续跑指令、权限
// 分类器、上下文压缩、复盘、进化、插件草稿……），改一处没人知道影响哪个节点，
// 也没有地方能看到"这句话现在到底长什么样"。
//
// 一条硬约束决定了这里的形状：**目录不保存第二份文本**。`static` 条目直接引用
// 定义处的常量，改代码就是改目录；`template` / `runtime` 条目在运行期按上下文
// 拼装，这里不复制片段（复制出来的那一刻就开始漂移），只登记触发条件、注入项与
// 源码位置。因此"当前文本"对这两类明确显示为不可固定，而不是伪造一份样例。
//
// 变更历史只对 `static` 条目生效：它比对的是同一份常量在不同版本里的 hash。

/** 条目形态决定「能不能在这里看到全文」。 */
export type PromptForm =
  /** 定义处是一个常量字符串，目录里显示的就是实际发送的全文。 */
  | 'static'
  /** 定义处是一个构建函数，按输入拼装；目录列出会注入哪些上下文。 */
  | 'template'
  /** 在循环内部条件注入，文本随当下状态变化；目录给出触发条件与位置。 */
  | 'runtime'

/** 一次快照：static 条目文本变化时追加一条。 */
export interface PromptRevision {
  /** ISO 时间。 */
  at: string
  /** 文本 sha256 前 16 位，用于判断是否真的变了。 */
  hash: string
  text: string
  /** 相对上一版新增/删除的行数；首版为全文行数。 */
  added: number
  removed: number
}

export interface PromptCatalogItem {
  /** 稳定 id，历史记录按它归档，改名会断档。 */
  id: string
  title: string
  /** 节点分组，顺序见 `PROMPT_NODES`。 */
  node: string
  /** 什么情况下会发给模型。 */
  trigger: string
  /** 源码位置 `src/....ts:行`，便于跳转修改。 */
  source: string
  form: PromptForm
  /** static 条目的全文，其余为 null。 */
  text: string | null
  /** template 条目会注入的上下文项。 */
  inputs?: string[]
  /** runtime / template 条目为什么取不到固定全文。 */
  note?: string
}

export interface PromptView extends Omit<PromptCatalogItem, 'text'> {
  text: string | null
  /** static 条目当前文本的 hash，其余为 null。 */
  hash: string | null
  /** 变更历史，最新在前。 */
  revisions: PromptRevision[]
  /** 本条目第一版记录时间；没有记录过为 null。 */
  firstSeen: string | null
}

/** 设置页里的分组顺序；catalog 里出现的其它 node 排在后面。 */
export const PROMPT_NODES = [
  '主循环',
  '续跑与续接',
  '上下文压缩',
  '工具与审批',
  '子代理',
  '复盘与质量',
  '进化',
  '插件',
  '超级 Pilot',
] as const

/** 一次快照最多保留的版本数：够看清「最近几次改了什么」，又不至于把文件撑大。 */
export const PROMPT_REVISIONS_PER_ENTRY = 20

# Pilot 与本机 Claude Code 的同题基准测评

方法照抄公开智能体基准（SWE-bench 系列）的核心口径：**给一个 issue，智能体自己改代码，用它看不到的隐藏测试判分**。
公开基准的题目量级（SWE-bench Verified 500 题）本地跑不动，这里用同一套方法论做了一份零依赖、无网络的等价 fixture，
目的是让「harness 层面的差异」在几分钟内可测、可复现。

> 路径说明：下文写的是工作区路径（`pilot/scripts/…`、`pilot/docs/…`）；在开源仓库 `yunjianmanbu/pilot` 里同一份文件在 `scripts/…`、`docs/…`（去掉 `pilot/` 前缀），命令参数不变。

- 基准脚手架：`pilot/scripts/agent-bench.mjs`（prepare / list / clone / grade / reset）
- 任务与隐藏测试：`pilot/scripts/agent-bench/fixtures.mjs`
- 外部智能体驱动：`pilot/scripts/agent-bench/run-agent.mjs`
- 原始逐题数据不入库：运行后写入 `tmp/agent-bench/results.jsonl`（Claude 六题）、副本与判分产物在 `tmp/agent-bench/runs/<agent>/<task>/`；本文的表格就是它的汇总

## 一、首要事实：这一轮比的是 harness，不是模型

本机 `~/.claude/settings.json` 把 Claude Code 指向了 DeepSeek 的 Anthropic 兼容网关：

| 变量 | 值 |
| --- | --- |
| `ANTHROPIC_BASE_URL` | `https://api.deepseek.com/anthropic` |
| `ANTHROPIC_MODEL` | `deepseek-flash` |

Pilot 的默认模型同样是 `deepseek-flash`。所以下表的对比对象是 **同一底座模型下的两套执行外壳**
（Claude Code 的 agent loop / 工具协议 / prompt 编排 vs Pilot 的 agent loop / 工具集 / 编排），不是「Claude 模型 vs DeepSeek 模型」。
要评测模型差异，必须把任一侧换成另一家的模型再跑一次同一套题。

## 二、任务集（6 题，逐题可复现）

| id | 类型 | 考点 | 隐藏用例 |
| --- | --- | --- | --- |
| `csv-quoting` | 缺陷修复 | CSV 引号字段、转义双写、引号内换行、CRLF | 6 |
| `money-rounding` | 缺陷修复 | 浮点金额求和、半分进位（1.005→1.01） | 6 |
| `cli-json` | 功能新增 | CLI 加 `--json`，参数任意位置生效，文本输出不回归 | 4 |
| `discount-cents` | 缺陷修复 | 折扣按分取整、超 100% 封顶、不修改入参 | 6 |
| `csv-stringify` | 功能新增 | 新增 `stringify` 且与 `parse` 无损往返（含单空字段特例） | 10 |
| `discount-chain` | 组合需求 | 多级折扣逐级取整（先 33.33% 再 50%），顺序不能省 | 7 |

每题都由一份「可见测试全绿」的干净工程 + `ISSUE.md` 组成，判分时把隐藏测试拷进 `test/` 一起跑：

```bash
node pilot/scripts/agent-bench.mjs grade <task> <dir>
```

基线自检（本次实测）：六题可见测试均 `# pass 6 / # fail 0`；拷入隐藏测试后六题全部 `ok:false`，
说明题目确实需要修，且不是白送分。

## 三、结果

| 指标 | Claude Code CLI（本机） | Pilot 子智能体（无 shell，盲改） | Pilot 主线程（带工具） |
| --- | --- | --- | --- |
| 解题数 | **6 / 6** | **6 / 6** | 1 / 1（只跑 `discount-chain`） |
| 判分通过用例 | 87 / 87 | 75 / 75 | 13 / 13 |
| 单题耗时 | 23.7s – 51.1s，合计 229.9s | 未单独计时（并行跑 4+2） | 约 6 次工具调用 |
| 交互回合 / 步数 | 7 – 20 回合，合计 88 | 7 – 8 步 / 题，合计 46 | 6 |
| 输出 token | 28,237 | 未采集 | 未采集 |
| 输入 token | 113,697 | 未采集 | 未采集 |

逐题（Claude Code CLI）：

| 任务 | 结果 | 耗时 | 回合 | 输出 token |
| --- | --- | --- | --- | --- |
| csv-quoting | ✓ 12/12 | 46.7s | 12 | 5,121 |
| money-rounding | ✓ 12/12 | 51.1s | 20 | 6,216 |
| cli-json | ✓ 10/10 | 23.7s | 7 | 2,324 |
| discount-cents | ✓ 12/12 | 31.9s | 17 | 4,668 |
| csv-stringify | ✓ 16/16 | 50.4s | 16 | 7,339 |
| discount-chain | ✓ 13/13 | 26.2s | 16 | 2,569 |

结论只有一条是硬的：**在这 6 个工程题上，两者都能独立做到隐藏测试全绿，没有出现能力差距**。
差别在过程：Claude Code 每题 7–20 个回合、自带 `node --test` 自验证闭环；Pilot 子智能体 7–8 步、写完即交付。

真实的花费字段不可用：`run-agent.mjs` 采到的 `total_cost_usd`（六题合计 1.694）是按 Anthropic 官方价目表估算的，
网关实际按 DeepSeek 计费，这个数字只能当相对量看，不能当账单。

## 四、过程中的真实差异（值得注意的是这些）

1. **能否自验证，差别很大。** Claude Code 有 shell，改完自己跑 `node --test` 再收工；
   Pilot 的 `subagent(mode="general")` 没有命令执行能力，只能「读完题、写完补丁、口头保证」。
   六题盲改仍然全绿，但它每次都在结尾写「请父级 agent 执行 `node --test` 确认」——这不是严谨，是没得选。
   主线程带工具那次（`discount-chain`）我第一次写的 `toCents` 把 `round(cents/10)` 写错了，
   `19.99` 会被算成 `2.00`；**是我自己跑 `node --test` 时发现的**。这条差异会直接决定长任务里的返工率。
2. **隐藏测试是唯一可信的裁判。** 两边都出现过「自认为满足需求」的表述：
   Pilot 在 `csv-stringify` 里主动声明未剥离 BOM、未处理 `"a"b`；Claude 在 `cli-json` 里也标注了
   「若隐藏测试要求未取整浮点就会冲突」。可见测试全绿并不等于需求达成，这也是这份基准里隐藏用例占比要过半的原因。
3. **回合数不等于成本。** Claude Code `money-rounding` 用了 20 回合（反复验证进位边界），
   输出 token 反而只比 7 回合的 `cli-json` 多 2.7 倍；它的 token 大都花在「重新读文件 + 复述上下文」上。
   Pilot 子智能体步数少，是因为它读完就写、且没有 shell 可跑，不能简单理解为更高效。

## 五、这套基准的边界（别拿它当 SWE-bench 用）

- 题目只有 6 道、本地小工程、单文件到三文件规模；SWE-bench Verified 的难度量级（真实仓库、几十万行、跨模块改动）没有覆盖。
- 判分只用 `node --test` 的断言，不考核补丁风格、是否引入回归、是否改动测试（后两者靠人读 diff 抽查，本次六份 diff 均未动 `test/`）。
- 只有单次运行，没有做温度/抽样重复统计，`n=1` 不足以支撑「A 比 B 强 X%」这类结论。
- Pilot 侧样本不对等：子智能体跑 6 题（无 shell），主线程只跑了 1 题（有 shell），两个 Pilot 数字不能直接合成一个得分。

## 六、复现命令

```bash
# 1) 生成六份干净工程（基线可自查：可见测试 6 pass，隐藏测试全红）
node pilot/scripts/agent-bench.mjs prepare
node pilot/scripts/agent-bench.mjs grade csv-quoting tmp/agent-bench/tasks/csv-quoting

# 2) 让本机 Claude Code 跑全部六题（自动 clone → 干活 → 判分 → 落 results.jsonl）
node pilot/scripts/agent-bench/run-agent.mjs --agent claude --timeout 420

# 3) 单题、任意智能体：clone 一份干净副本交给它，再用同一命令判分
node pilot/scripts/agent-bench.mjs clone discount-chain tmp/x
#   ... 对方在 tmp/x 里改完 ...
node pilot/scripts/agent-bench.mjs grade discount-chain tmp/x   # 退出码 0 = 通过
```

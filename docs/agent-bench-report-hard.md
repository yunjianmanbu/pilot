# Pilot vs Claude Code 本地基准报告（第二轮：困难集）

> 结论先行：在 13 道自建题目上**两侧全部通过，没有分出优劣**。困难集并没有把差距拉出来，
> 说明这类自建小工程已经饱和。要得到可判优劣的数据，需要升到真实仓库级基准（见末节）。
>
> 路径说明：下文写的是工作区路径（`pilot/scripts/…`）；在开源仓库 `yunjianmanbu/pilot` 里同一份文件在 `scripts/…`（去掉 `pilot/` 前缀），命令参数不变。

## 1. 方法

SWE-bench 风格：给一个 issue 文本，让智能体自己改代码，用**它看不到的**测试判分。
判分口径统一为 `node --test`：可见测试 + 隐藏用例全过才算解决；同时校验 `test/` 未被改动（改测试直接判负）。

| 层级 | 题目 | 结构 | 隐藏用例断言什么 |
| --- | --- | --- | --- |
| 简单集（上一轮） | 6 题 | 单文件函数 | 单函数返回值、边界值 |
| 困难集 | 5 题 | 5 文件（money/tax/discount/cart/invoice），需跨文件改动 | 跨模块恒等式（逐行之和 = 总额）、异常类型、封顶 |
| 陷阱集 | 2 题 | 同上，且要求互相牵动 | 语义交互（免税行仍参与折扣）、精确抵消、`-0` 边界 |

命令：

```bash
node pilot/scripts/agent-bench-hard.mjs prepare      # 生成 7 份干净副本（含 ISSUE.md）
node pilot/scripts/agent-bench-hard.mjs verify       # 自检：base 必失败 + 参考解必通过
node pilot/scripts/agent-bench/run-agent-hard.mjs --agent claude-code --label r1   # Claude Code 跑完自动判分
node pilot/scripts/agent-bench-hard.mjs grade <task> <dir>                          # 任意实现判分
```

## 2. 自检矩阵（防止题目白送分）

`verify` 输出 `allGood: true`：7 道题的未修改副本全部失败（每题 2–4 条隐藏用例红），
参考解全部通过（13–17 条用例全绿）。说明题目确实需要真实改动，且参考解不是唯一解（两侧实现路径都与参考解不同）。

## 3. 结果

### Claude Code CLI（`--permission-mode bypassPermissions`，可读写、可运行测试）

| 任务 | 结果 | 耗时 | 回合 | 输出 token | 改动文件 |
| --- | --- | --- | --- | --- | --- |
| tax-per-line | ✓ 15/15 | 49.5s | 14 | 7,322 | 1 |
| sku-merge | ✓ 14/14 | 35.1s | 15 | 4,494 | 1 |
| include-tax-option | ✓ 13/13 | 40.8s | 18 | 4,662 | 1 |
| invoice-roundtrip | ✓ 14/14 | 63.6s | 20 | 9,300 | 1 |
| tier-rounding | ✓ 15/15 | 61.4s | 23 | 9,101 | 2 |
| category-exempt（陷阱） | ✓ 17/17 | 28.2s | 18 | 3,238 | 2 |
| credit-note（陷阱） | ✓ 15/15 | 44.9s | 20 | 6,653 | 1 |
| **合计** | **7/7** | **323s** | **128** | **44.8k** | — |

### Pilot（子智能体路径：可读写、**无命令执行**，只能盲改）

| 任务 | 结果 | 结论步数 |
| --- | --- | --- |
| tax-per-line | ✓ 15/15 | 8 |
| sku-merge | ✓ 14/14 | 7 |
| include-tax-option | ✓ 13/13 | 9 |
| invoice-roundtrip | ✓ 14/14 | 9 |
| tier-rounding | ✓ 15/15 | 11 |
| category-exempt（陷阱） | ✓ 17/17 | 11 |
| credit-note（陷阱） | ✓ 15/15 | 7 |
| **合计** | **7/7** | **62 步** |

## 4. 值得記錄的三点观察

1. **两侧都能通过，但路径不同。** Claude Code 靠「改 → 跑测试 → 看红 → 再改」收敛，平均 18 回合；
   Pilot 子智能体完全没有执行能力，靠阅读 + 手算推演一次成型，平均 8.9 步。
   两者实现也不一样：`tax-per-line` 上 Pilot 用整数基点（`rate*10000`）规避 `0.0725*200 = 14.499999999999998` 的浮点陷阱，
   参考解用 `Math.round(amount*rate)`，Claude Code 用另一种写法——都过。
2. **`-0` 陷阱有效但没难度。** `credit-note` 要求 0 金额不得是 `-0`，两侧都主动做了归一化，
   Claude Code 用 `Object.is` 检查、Pilot 子智能体用 `value === 0 ? 0 : -value`。
3. **结构性风险仍在 Pilot 侧。** 子智能体不能运行测试，本次 7 题全对说明它在「可静态推理的任务」上够用；
   但一旦任务的正确性依赖实验（读不出来的行为差异），它没有自证手段，只能把不确定性写进汇报（本次每题都写了「请父 agent 复核」）。
   Claude Code 不存在这个缺口。

## 5. 为什么仍然判不出优劣

- 两侧用的是同一个上游模型（本机 `~/.claude/settings.json` 指向 DeepSeek 的 Anthropic 兼容端点，
  Pilot 默认同为 `deepseek-flash`），比的是执行外壳，不是模型能力。
- 题目规模仍是 5 个源文件、约 200 行、无依赖、无构建。增量出题到这个量级已饱和：
  13 题、两侧 13/13，没有任何一题把两边分开。
- `n=1`，无重复抽样；隐藏用例是我自己写的，存在作者偏差，且我知道隐藏用例内容，是评分者而非盲评者。
- Claude Code 的 stderr 有 `[claude-code:unrecognized_model] {"model":"deepseek-flash"}`，
  说明该 CLI 不认识这个名字但仍发到了 DeepSeek 端点；究竟落哪个模型无法从前端确认。

## 6. 下一步要真出结论，需要升到仓库级基准

自建 fixture 的天花板已经到了。可判优劣的做法只有一个方向：**真实仓库 + 真实历史 issue + 官方测试**。

- SWE-bench Verified（500 题，含 Python 大仓、需要多文件改动与既有测试全绿）；
- 或本仓库自身的 git 历史回放：取 `pilot/pilot` 的历史 commit，回退到父提交，把 commit message 当 issue，
  用 commit 自带的测试改动当隐藏用例（本机已有仓库，不需要联网取数据）。

后者可以立刻做，且不受网络限制；若要做，建议下一轮直接以它为主，而不是继续加自建题。

import { describe, expect, it } from 'vitest'
import type { Plan, StoredMessage } from '../src/shared/types'
import {
  answerMessageIds,
  buildTranscript,
  isDeliverableText,
  processParts,
  recentProcessParts,
  runsWithAnswer,
  toolStatusLabel,
} from '../src/renderer/src/ui'
import { setLocale } from '../src/renderer/src/i18n'

// 界面文案有中文与英文两张表，默认值取系统语言（CI runner 是 en-US）。这个文件断言的是
// 中文标签，先钉住语言，否则在本机绿、CI 红。
setLocale('zh-CN')

function plan(): Plan {
  return {
    goal: '修复登录',
    updatedAt: '2026-01-01T00:00:00.000Z',
    items: [
      { id: 'plan-1', text: '定位问题', status: 'done' },
      { id: 'plan-2', text: '补充测试', status: 'pending' },
    ],
  }
}

function assistant(overrides: Partial<StoredMessage> = {}): StoredMessage {
  return {
    id: 'message-1',
    role: 'assistant',
    content: '已完成。',
    createdAt: '2026-01-01T00:00:00.000Z',
    runId: 'run-1',
    ...overrides,
  }
}

describe('execution process window', () => {
  function longRun(): ReturnType<typeof buildTranscript> {
    const toolCalls = Array.from({ length: 4 }, (_, index) => ({
      id: `call-${index}`,
      name: 'read_file',
      arguments: { path: `f${index}.ts` },
    }))
    return buildTranscript([
      assistant({ id: 'a1', content: '', reasoning: '先看目录', toolCalls: toolCalls.slice(0, 2) }),
      assistant({ id: 'a2', content: '继续读文件', reasoning: '再看实现', toolCalls: toolCalls.slice(2) }),
    ])
  }

  it('keeps reasoning, notes and tool calls in one chronological order', () => {
    const process = longRun().find((block) => block.kind === 'process')
    if (!process || process.kind !== 'process') throw new Error('missing process block')
    expect(processParts(process).map((part) => part.kind)).toEqual([
      'reasoning',
      'tool',
      'tool',
      'reasoning',
      'note',
      'tool',
      'tool',
    ])
  })

  it('collapses to the five newest steps and reports how many were hidden', () => {
    const process = longRun().find((block) => block.kind === 'process')
    if (!process || process.kind !== 'process') throw new Error('missing process block')
    const { parts, hidden } = recentProcessParts(process, 5)
    expect(hidden).toBe(2)
    expect(parts).toHaveLength(5)
    expect(parts.map((part) => part.key)).toEqual(
      processParts(process).slice(-5).map((part) => part.key),
    )
  })

  it('shows everything when the run has fewer steps than the window', () => {
    const blocks = buildTranscript([
      assistant({
        id: 'short',
        content: '',
        toolCalls: [{ id: 'only-call', name: 'git_status', arguments: {} }],
      }),
    ])
    const process = blocks.find((block) => block.kind === 'process')
    if (!process || process.kind !== 'process') throw new Error('missing process block')
    const { parts, hidden } = recentProcessParts(process, 5)
    expect(hidden).toBe(0)
    expect(parts).toHaveLength(1)
  })
})

describe('one run, one execution box', () => {
  function step(id: string, callId: string): StoredMessage {
    return assistant({
      id,
      content: '',
      toolCalls: [{ id: callId, name: 'read_file', arguments: { path: 'a.ts' } }],
    })
  }

  function output(id: string, callId: string): StoredMessage {
    return {
      id,
      role: 'tool',
      content: 'ok',
      createdAt: '2026-01-01T00:00:00.500Z',
      runId: 'run-1',
      toolCallId: callId,
    }
  }

  it('keeps a note written in the middle of a run inside the same box', () => {
    // 一次运行里，模型常在两批工具调用之间插一句「继续看另一处」。那句说在下一批
    // 调用之前，属于这次运行，不是回答；以前它会把一轮拆成两个执行框。
    const blocks = buildTranscript([
      step('s1', 'call-1'),
      output('t1', 'call-1'),
      assistant({ id: 'note', content: '再看另一处' }),
      step('s2', 'call-2'),
      output('t2', 'call-2'),
      assistant({ id: 'answer', content: '改好了', runId: 'run-1' }),
    ])

    const boxes = blocks.filter((block) => block.kind === 'process')
    expect(boxes).toHaveLength(1)
    // 回答仍然独立成块，而且在图最下面。
    expect(blocks.map((block) => block.kind)).toEqual(['process', 'assistant'])
    const box = boxes[0]
    if (!box || box.kind !== 'process') throw new Error('missing process block')
    expect(box.text).toEqual(['再看另一处'])
  })

  it('keeps a file-only user message whose text is empty', () => {
    // 拖一个文件就发，正文为空、只有 references：以前会被整条跳过，会话里看不到。
    const blocks = buildTranscript([
      {
        id: 'u-file',
        role: 'user',
        content: '',
        createdAt: '2026-01-01T00:00:00.000Z',
        references: ['uploads/report.crash'],
      },
    ])
    expect(blocks.map((block) => block.kind)).toEqual(['user'])
    const user = blocks[0]
    if (!user || user.kind !== 'user') throw new Error('missing user block')
    expect(user.references).toEqual(['uploads/report.crash'])
  })

  it('starts a new box when the next turn runs again', () => {
    // 新一轮的提问把上一轮的框结束掉：两个 run 就是两个框。
    const blocks = buildTranscript([
      assistant({ id: 'u1', role: 'user', content: '第一件事', runId: undefined }),
      step('s1', 'call-1'),
      output('t1', 'call-1'),
      assistant({ id: 'a1', content: '第一件完成', runId: 'run-1' }),
      {
        id: 'u2',
        role: 'user',
        content: '第二件事',
        createdAt: '2026-01-01T00:00:02.000Z',
      },
      assistant({
        id: 's2',
        content: '',
        runId: 'run-2',
        createdAt: '2026-01-01T00:00:03.000Z',
        toolCalls: [{ id: 'call-2', name: 'git_status', arguments: {} }],
      }),
      {
        id: 't2',
        role: 'tool',
        content: 'clean',
        createdAt: '2026-01-01T00:00:03.500Z',
        runId: 'run-2',
        toolCallId: 'call-2',
      },
      assistant({ id: 'a2', content: '第二件完成', runId: 'run-2', createdAt: '2026-01-01T00:00:04.000Z' }),
    ])

    const boxes = blocks.filter((block) => block.kind === 'process')
    expect(boxes).toHaveLength(2)
    expect(boxes.map((block) => (block.kind === 'process' ? block.runId : ''))).toEqual([
      'run-1',
      'run-2',
    ])
  })
})

describe('report written before the closing cleanup', () => {
  function report(): string {
    const rows = Array.from({ length: 8 }, (_, index) => `| 检查项 ${index + 1} | 实测值 ${index + 1} | 结论正常 |`)
    return [
      '## 结果',
      '',
      '按只读方式完成探查，没有修改任何文件，也没有重启容器。',
      '',
      '### 一、部署现状',
      '',
      '| 项 | 值 | 结论 |',
      '| --- | --- | --- |',
      ...rows,
      '',
      '### 二、待办',
      '',
      '- 提醒任务的异常日志需要补一层上下文',
      '- 支付回调的签名校验只应该做一次',
      '- 前端构建产物需要重新生成',
      '- 部署文档补一节回滚步骤',
      '',
      '```',
      'ssh root@host "docker ps --format {{.Names}}"',
      '```',
      '',
      '以上均为实测结果，本轮未做任何变更。',
    ].join('\n')
  }

  function cleanupStep(): StoredMessage {
    return {
      id: 'cleanup',
      role: 'assistant',
      content: '',
      createdAt: '2026-01-01T00:00:03.000Z',
      runId: 'run-1',
      toolCalls: [{ id: 'call-clean', name: 'run_shell', arguments: { command: 'rm tmp/probe.sh' } }],
    }
  }

  function cleanupOutput(): StoredMessage {
    return {
      id: 'cleanup-output',
      role: 'tool',
      content: 'removed',
      createdAt: '2026-01-01T00:00:03.500Z',
      runId: 'run-1',
      toolCallId: 'call-clean',
    }
  }

  it('shows the report in the dialogue instead of the collapsed box', () => {
    // 真实现场：模型先写完 7KB 结果，然后删临时脚本、给出一句收尾。旧规则按
    // 「这一段后面还有步骤」把报告塞进执行框，正文只剩那句收尾。
    const body = report()
    const blocks = buildTranscript([
      assistant({
        id: 'work',
        content: '',
        toolCalls: [{ id: 'call-1', name: 'run_shell', arguments: { command: 'ssh host ls' } }],
      }),
      {
        id: 'work-output',
        role: 'tool',
        content: 'total 12',
        createdAt: '2026-01-01T00:00:01.500Z',
        runId: 'run-1',
        toolCallId: 'call-1',
      },
      assistant({ id: 'report', content: body }),
      cleanupStep(),
      cleanupOutput(),
      assistant({ id: 'closing', content: '临时脚本已清理。' }),
    ])

    const answer = blocks.find((block) => block.id === 'report')
    expect(answer?.kind).toBe('assistant')
    expect(answer?.kind === 'assistant' ? answer.content : '').toBe(body)
    // 报告之后的那次清理仍是过程：单独一个框，排在报告下面。
    // 报告已交付后该 run 不再产生答案块，流式视图同样把后续文本放进步骤框，
    // 两边保持一致，否则同一条回复在流式中与重载后位置不同。
    expect(blocks.map((block) => block.kind)).toEqual(['process', 'assistant', 'process'])
    const box = blocks[2]
    expect(box?.kind === 'process' ? box.tools.length : 0).toBe(1)
    // 报告不再作为说明出现在任何执行框里。
    for (const block of blocks) {
      if (block.kind !== 'process') continue
      expect(block.text.some((part) => part.length >= body.length)).toBe(false)
    }
  })

  it('keeps a report that shares its message with closing tool calls', () => {
    const body = report()
    const blocks = buildTranscript([
      assistant({
        id: 'report-and-clean',
        content: body,
        toolCalls: [{ id: 'call-clean', name: 'run_shell', arguments: { command: 'rm -f tmp.sh' } }],
      }),
      cleanupOutput(),
      assistant({ id: 'closing', content: '收尾完成。' }),
    ])
    expect(blocks.map((block) => block.kind)).toEqual(['assistant', 'process'])
    const box = blocks[1]
    expect(box?.kind === 'process' ? box.text : []).toEqual(['收尾完成。'])
    expect(blocks[0]?.kind === 'assistant' ? blocks[0].content : '').toBe(body)
  })

  it('keeps a short mid-run sentence inside the box', () => {
    // 回归护栏：长报告之外的说明仍属于过程，不能被提到正文里。
    const blocks = buildTranscript([
      assistant({
        id: 'step-1',
        content: '',
        toolCalls: [{ id: 'call-1', name: 'read_file', arguments: { path: 'a.ts' } }],
      }),
      assistant({ id: 'note', content: '## 下一步\n继续看另一处实现。' }),
      assistant({
        id: 'step-2',
        content: '',
        toolCalls: [{ id: 'call-2', name: 'read_file', arguments: { path: 'b.ts' } }],
      }),
      assistant({ id: 'answer', content: '看完了。' }),
    ])
    expect(blocks.map((block) => block.kind)).toEqual(['process', 'assistant'])
    const box = blocks[0]
    expect(box?.kind === 'process' ? box.text : []).toEqual(['## 下一步\n继续看另一处实现。'])
  })

  it('counts a report as the run\'s answer so paging does not add a placeholder', () => {
    // 报告已经是这一轮可见的交付物，分页回看时不需要再加一个「未载入」占位框。
    const messages = [
      assistant({
        id: 'step-1',
        content: '',
        toolCalls: [{ id: 'call-1', name: 'read_file', arguments: { path: 'a.ts' } }],
      }),
      assistant({ id: 'report', content: report() }),
      cleanupStep(),
      assistant({ id: 'closing', content: '收尾完成。' }),
    ]
    expect([...runsWithAnswer(messages)]).toEqual(['run-1'])
  })

  it('keeps a closing recap out of the answer slot', () => {
    // 真例（xiaofang-workspace 第一轮）：报告后面跟了一段「校验通过，结论未变」，
    // 两段都有标题和表格，看上去像两份并列的结论。收尾标题的段落是补充，不是答案。
    const recap = [
      '## 逐项收尾',
      '',
      '证据链已跑通，报告结论未被推翻。本轮实际执行的是端到端可复现检查，所有取数均来自盘点表原始记录。',
      '',
      '| 脚本 | 检查 | 结果 |',
      '| --- | --- | --- |',
      '| a.mjs | node --check | 7/7 通过 |',
      '| b.mjs | 实跑 | 通过 |',
      '| c.mjs | 实跑 | 通过 |',
      '',
      ...Array.from({ length: 8 }, (_, index) => `- 第 ${index + 1} 条：只读取，未改动，产物 md5 与既有文件一致。`),
      '',
      '复现命令：`node group.mjs`。',
    ].join('\n')
    const messages = [
      assistant({
        id: 'step-1',
        content: '',
        toolCalls: [{ id: 'call-1', name: 'run_shell', arguments: { command: 'node', args: [] } }],
      }),
      assistant({ id: 'report', content: report() }),
      cleanupStep(),
      assistant({ id: 'recap', content: recap }),
    ]
    const blocks = buildTranscript(messages)
    expect(blocks.map((block) => block.kind)).toEqual(['process', 'assistant', 'process'])
    const answers = blocks.filter((block) => block.kind === 'assistant')
    expect(answers).toHaveLength(1)
    expect(answers[0]?.kind === 'assistant' ? answers[0].id : '').toBe('report')
    // 第二段没丢，收在过程里
    const allProcess = blocks
      .filter((block) => block.kind === 'process')
      .flatMap((block) => (block.kind === 'process' ? block.text : []))
      .join('\n')
    expect(allProcess).toContain('证据链已跑通')
  })

  it('hands the answer slot to the newest rewritten conclusion report', () => {
    // 真例（「系统优化-1」最后一轮）：同一 run 里连写四份 `## 结果`，第一份之后
    // 还有 7 次调用，最后一份才是最终回复。旧规则把第一份锁成答案，最终回复
    // 被收进执行过程的说明里。
    const call = (id: string) => ({ id, name: 'run_shell', arguments: { command: 'true' } })
    const rewrite = (n: number) => `${report()}\n\n第 ${n} 次重写。`
    const messages: StoredMessage[] = [
      assistant({ id: 'first', content: rewrite(1) }),
      ...Array.from({ length: 7 }, (_, index) =>
        assistant({
          id: `work-${index}`,
          content: '',
          toolCalls: [call(`call-${index}`)],
        }),
      ),
      assistant({ id: 'third', content: rewrite(3) }),
      assistant({ id: 'fourth', content: rewrite(4) }),
    ]
    expect([...answerMessageIds(messages)]).toEqual(['fourth'])
    const blocks = buildTranscript(messages)
    const answers = blocks.filter((block) => block.kind === 'assistant')
    expect(answers).toHaveLength(1)
    expect(answers[0]?.id).toBe('fourth')
  })

  it('hands the answer slot to the conclusion when the first report was a checkpoint', () => {
    // 真例（tooth 工作区「项目运维」）：第 70 条写了一份带 `## 复盘` 标题的中间
    // 小结，之后又跑了 100+ 次工具调用。旧规则把这份小结锁成答案，2305 字符的
    // 最终结论被降级成执行框里的一行说明，读者看到的只有「过程中最后一条说明」。
    // 夹具用 9 次后续调用代表那段长工作（阈值见 ui.ts 的 REPORT_CHECKPOINT_CALLS）。
    const checkpoint = report()
    const conclusion = [report(), '', '本轮结论：图片上传功能本身没有问题，是缓存键少了租户前缀。'].join('\n')
    const work: StoredMessage[] = Array.from({ length: 9 }, (_, index) =>
      assistant({
        id: `step-${index + 3}`,
        content: '',
        toolCalls: [
          { id: `call-${index + 3}`, name: 'run_shell', arguments: { command: 'grep -n cache' } },
        ],
      }),
    )
    const messages: StoredMessage[] = [
      assistant({
        id: 'step-1',
        content: '',
        toolCalls: [{ id: 'call-1', name: 'read_file', arguments: { path: 'a.ts' } }],
      }),
      {
        id: 'out-1',
        role: 'tool',
        content: 'ok',
        createdAt: '2026-01-01T00:00:01.500Z',
        runId: 'run-1',
        toolCallId: 'call-1',
      },
      assistant({
        id: 'checkpoint',
        content: checkpoint,
        toolCalls: [{ id: 'call-2', name: 'run_shell', arguments: { command: 'ls' } }],
      }),
      ...work,
      assistant({ id: 'conclusion', content: conclusion }),
    ]
    const blocks = buildTranscript(messages)
    const answers = blocks.filter((block) => block.kind === 'assistant')
    expect(answers).toHaveLength(1)
    expect(answers[0]?.kind === 'assistant' ? answers[0].id : '').toBe('conclusion')
    // 小结没丢，收在执行框里
    const notes = blocks
      .filter((block) => block.kind === 'process')
      .flatMap((block) => (block.kind === 'process' ? block.text : []))
    expect(notes).toContain(checkpoint)
    // 这一轮仍然「有答案」，分页回看时不该再补一个未载入占位框
    expect([...runsWithAnswer(messages)]).toEqual(['run-1'])
  })
})

describe('isDeliverableText', () => {
  it('separates a report from a line of narration', () => {
    // 同一个判据在流式阶段也生效：报告不滑进执行框。
    expect(isDeliverableText('## 结果\n\n已完成探查，没有改动任何文件。')).toBe(false)
    expect(
      isDeliverableText(
        `## 结果\n\n${'按只读方式完成探查，未做任何变更。'.repeat(20)}\n\n### 一、现状`,
      ),
    ).toBe(true)
    expect(isDeliverableText('再看另一处实现。')).toBe(false)
    const table = ['| 项 | 值 |', '| --- | --- |', '| a | 1 |', `| b | ${'x'.repeat(320)} |`]
    expect(isDeliverableText(table.join('\n'))).toBe(true)
    expect(isDeliverableText(`看完了，${'没有其它发现。'.repeat(60)}`)).toBe(false)
  })
})

describe('buildTranscript plan snapshots', () => {
  it('carries the turn plan through to the rendered assistant answer', () => {
    const blocks = buildTranscript([assistant({ plan: plan() })])
    expect(blocks).toHaveLength(1)
    const block = blocks[0]
    expect(block?.kind).toBe('assistant')
    expect(block?.kind === 'assistant' ? block.plan?.goal : undefined).toBe('修复登录')
  })

  it('leaves answers without a plan unchanged', () => {
    const blocks = buildTranscript([assistant()])
    expect(blocks[0]?.kind).toBe('assistant')
    expect(blocks[0]?.kind === 'assistant' ? blocks[0].plan : null).toBeUndefined()
  })

  it('does not attach the plan to the collapsed process block', () => {
    const blocks = buildTranscript([
      assistant({
        id: 'tool-turn',
        content: '',
        toolCalls: [{ id: 'call-1', name: 'read_file', arguments: { path: 'a.ts' } }],
        plan: plan(),
      }),
      assistant({ id: 'answer', content: '完成', plan: plan() }),
    ])
    const process = blocks.find((block) => block.kind === 'process')
    const answer = blocks.find((block) => block.kind === 'assistant')
    expect(process ? Object.hasOwn(process, 'plan') : false).toBe(false)
    expect(answer?.kind === 'assistant' ? answer.plan?.items.length : undefined).toBe(2)
  })
})

describe('a paused tool call replays as interrupted', () => {
  it('keeps the interrupted flag instead of showing a red failure', () => {
    // 用户在手机上按了暂停，正在跑的命令被 abort。这条结果落盘时带 interrupted，
    // 重开会话 / 换到桌面端后必须还是「已中断」，不能变回红色「失败」。
    const blocks = buildTranscript([
      assistant({
        id: 'a-paused',
        content: '',
        toolCalls: [{ id: 'call-paused', name: 'run_shell', arguments: { command: 'pnpm build' } }],
      }),
      {
        id: 'tool-paused',
        role: 'tool',
        content: '［已中断］用户暂停或停止了这一轮，「run_shell」没有执行完，也没有输出；如果还需要结果，请重新调用。',
        toolCallId: 'call-paused',
        name: 'run_shell',
        interrupted: true,
        createdAt: '2026-01-01T00:00:05.000Z',
        runId: 'run-1',
      },
    ])

    const process = blocks.find((block) => block.kind === 'process')
    if (!process || process.kind !== 'process') throw new Error('missing process block')
    const tool = process.tools[0]
    expect(tool?.status).toBe('interrupted')
    expect(tool?.result?.interrupted).toBe(true)
    expect(toolStatusLabel(tool?.status ?? 'ok')).toBe('已中断')
    expect(toolStatusLabel('error')).toBe('失败')
  })

  it('treats a stored `ERROR: Run cancelled` result as interrupted', () => {
    // interrupted 标记是后来才加的：更早暂停落盘的消息只有 `ERROR: Run cancelled`
    // 与一行 `(no output)`，还带着 isError。历史会话回放时不能再染红。
    const blocks = buildTranscript([
      assistant({
        id: 'a-legacy',
        content: '',
        toolCalls: [{ id: 'call-legacy', name: 'run_shell', arguments: { command: 'pnpm build' } }],
      }),
      {
        id: 'tool-legacy',
        role: 'tool',
        content: 'ERROR: Run cancelled\n\n(no output)',
        toolCallId: 'call-legacy',
        name: 'run_shell',
        isError: true,
        createdAt: '2026-01-01T00:00:06.000Z',
        runId: 'run-1',
      },
    ])

    const process = blocks.find((block) => block.kind === 'process')
    if (!process || process.kind !== 'process') throw new Error('missing process block')
    const tool = process.tools[0]
    expect(tool?.status).toBe('interrupted')
    expect(tool?.result?.interrupted).toBe(true)
    expect(tool?.result?.output).toBe('')
  })
})

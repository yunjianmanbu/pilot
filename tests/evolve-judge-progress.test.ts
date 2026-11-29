import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { judgeProgressText } from '../src/core/evolve'

/**
 * 「判定优劣」这一步要跑几十次真模型，面板上只有一句「正在判定」时，
 * 人和脚本都分不清是在跑还是卡住。这条文案是唯一能看出来的东西，
 * 所以它自己也得有测试：写错时人看到的是「一切正常」。
 */
describe('判定进度文案', () => {
  const withLoop = (build: (loopRoot: string) => void): string => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-judge-'))
    const loopRoot = join(root, 'loop')
    mkdirSync(loopRoot, { recursive: true })
    build(loopRoot)
    return root
  }

  const cleanup = (root: string): void => {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }

  it('没有 progress.json 时返回空串，让调用方保留原来的相位文案', () => {
    const root = withLoop(() => {})
    try {
      expect(judgeProgressText(join(root, 'loop'))).toBe('')
    } finally {
      cleanup(root)
    }
  })

  it('把进度翻成「第 i/n 次（题名），已完成 d 次」', () => {
    const root = withLoop((loopRoot) => {
      const dir = join(loopRoot, 'candidates', 'abc', 'bench')
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'progress.json'),
        JSON.stringify({ index: 2, total: 9, task: 'money-rounding', done: 1, phase: 'running' }),
      )
    })
    try {
      expect(judgeProgressText(join(root, 'loop'))).toBe('正在跑题库：第 2/9 次（money-rounding），已完成 1 次')
    } finally {
      cleanup(root)
    }
  })

  it('跑完写 finished 时给出下一段在干什么，而不是停在最后一次', () => {
    const root = withLoop((loopRoot) => {
      const dir = join(loopRoot, 'baselines', '70d1e7f', 'all-r3')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'progress.json'), JSON.stringify({ index: 39, total: 39, phase: 'finished' }))
    })
    try {
      expect(judgeProgressText(join(root, 'loop'))).toBe('题库跑完了（39 次），正在算对比与门禁…')
    } finally {
      cleanup(root)
    }
  })

  it('按修改时间挑最新那份：基线还在写时不拿候选的旧进度冒充', () => {
    const root = withLoop((loopRoot) => {
      const older = join(loopRoot, 'candidates', 'abc', 'bench')
      const newer = join(loopRoot, 'baselines', '70d1e7f', 'only_money-rounding-r3')
      mkdirSync(older, { recursive: true })
      mkdirSync(newer, { recursive: true })
      writeFileSync(join(older, 'progress.json'), JSON.stringify({ index: 9, total: 9, task: 'old' }))
      writeFileSync(join(newer, 'progress.json'), JSON.stringify({ index: 3, total: 6, task: 'new' }))
    })
    try {
      expect(judgeProgressText(join(root, 'loop'))).toBe('正在跑题库：第 3/6 次（new），已完成 0 次')
    } finally {
      cleanup(root)
    }
  })

  it('半截 JSON 不抛异常：那时脚本正在写，面板该继续显示上一句', () => {
    const root = withLoop((loopRoot) => {
      const dir = join(loopRoot, 'candidates', 'abc', 'bench')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'progress.json'), '{"index": 3, "tot')
    })
    try {
      expect(judgeProgressText(join(root, 'loop'))).toBe('')
    } finally {
      cleanup(root)
    }
  })
})

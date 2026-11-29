import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 桌面端「自循环进化」页签的两条不变式：
 *
 *   1. 它在「设置 → 进化」里注册过 —— 注册不上，用户就看不到按钮；
 *   2. 面板发出的每个动作名都在 `core/evolve.ts` 的 switch 里 —— 名字写错不会
 *      在 typecheck 里报（action 是 string），只会在用户点下去时才炸。
 *
 * 这两条都是「改一处忘了另一处」才会破的地方，所以用源码级断言钉住。
 */
const here = __dirname
const renderer = path.join(here, '..', 'src', 'renderer', 'src', 'components')
const workspaceTabs = readFileSync(path.join(renderer, 'EvolutionWorkspace.tsx'), 'utf8')
const panel = readFileSync(path.join(renderer, 'LoopEvolutionPanel.tsx'), 'utf8')
const core = readFileSync(path.join(here, '..', 'src', 'core', 'evolve.ts'), 'utf8')

describe('自循环进化页签', () => {
  it('registers a loop tab inside the evolution hub', () => {
    expect(workspaceTabs).toContain("id: 'loop'")
    expect(workspaceTabs).toContain('<LoopEvolutionPanel')
  })

  it('only calls actions the main process implements', () => {
    // 主进程 `action()` 的 switch 分支；`default` 会抛「不支持该操作」。
    const implemented = new Set(
      [...core.matchAll(/case '([A-Za-z]+)':/g)].map((match) => match[1] as string),
    )
    expect(implemented.size).toBeGreaterThan(5)
    // 面板自己发起动作有三条路：`run(...)`、脏工作区时的 `stashThen(...)`，
    // 以及直接调桥（暂存/恢复）。三处的第一个字面量都是动作名。
    const used = new Set(
      [...panel.matchAll(/(?:run|stashThen|evolveAction)\(\s*'([A-Za-z]+)'/g)].map(
        (match) => match[1] as string,
      ),
    )
    expect(used.size).toBeGreaterThan(3)
    expect([...used].filter((name) => !implemented.has(name))).toEqual([])
  })

  it('keeps the three worktree modes the panel offers', () => {
    // `worktree` 只认 stash / commit / pop，写错就是一条运行期报错。
    const modes = new Set(
      [...panel.matchAll(/evolveAction\('worktree',\s*\{\s*mode:\s*'([a-z]+)'/g)].map(
        (match) => match[1] as string,
      ),
    )
    const hasStashThen = panel.includes("evolveAction('worktree', { mode: 'stash' })")
    expect(hasStashThen).toBe(true)
    expect([...modes].filter((mode) => !['stash', 'commit', 'pop'].includes(mode))).toEqual([])
    expect(core).toContain('只认 stash / commit / pop')
  })
})

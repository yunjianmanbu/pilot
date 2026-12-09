import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 「未设置默认工作区」时，设置页必须还有路可走。
 *
 * 这一层守的是两件在源码里看不出来、只有在界面上才暴露的事：
 *   1. 默认位置为空时不能只剩一个置灰的「更换位置…」——那里要有一份「更换」的
 *      前提是旧目录存在（migrate 会先复制），空值时只会报错，用户就没入口了；
 *   2. 分节说明必须和主进程真实规则一致。旧文案写的是「系统会用你最早添加的
 *      工作区」，而那正是被撤掉的规则——说明留在界面上比没有更糟。
 */
const root = path.join(__dirname, '..')
const read = (...parts: string[]) => readFileSync(path.join(root, ...parts), 'utf8')

const dialog = read('src', 'renderer', 'src', 'components', 'SettingsDialog.tsx')
const localeEn = read('src', 'renderer', 'src', 'locale-en.ts')
const store = read('src', 'main', 'store.ts')

describe('默认工作区的界面入口', () => {
  it('没有默认位置时给的是「选择位置…」，不是置灰的「更换位置…」', () => {
    // 「更换位置」只在一个条件成立时出现：设置里已经有路径（有东西可搬）。
    expect(dialog).toContain('hidden={!settings.defaultWorkspacePath}')
    // 反过来：没有路径时渲染挑选目录的按钮，并且它不被那条 disabled 条件牵连。
    expect(dialog).toMatch(/settings\.defaultWorkspacePath \? null : \(/s)
    expect(dialog).toContain('pickDefaultWorkspace')
    expect(dialog).toContain('t("选择位置…")')
  })

  it('选位置不复制目录（没有旧目录可复制），只改落点', () => {
    // 挑选目录后回交给 useAsDefaultWorkspace；只有那个函数真在改设置。
    const picked = dialog.slice(dialog.indexOf('const pickDefaultWorkspace'))
    const pickBody = picked.slice(0, picked.indexOf('const otherWorkspaces'))
    expect(pickBody).toContain('useAsDefaultWorkspace(picked)')
    expect(pickBody).not.toContain('migrateDefaultWorkspace')

    // migrateWorkspace（会先复制目录）走的是另一条 IPC；两个名字不能混。
    const apply = dialog.slice(dialog.indexOf('const useAsDefaultWorkspace'))
    const applyBody = apply.slice(0, apply.indexOf('const pickDefaultWorkspace'))
    expect(applyBody).toContain('updateSettings({ defaultWorkspacePath: path })')
    expect(applyBody).not.toContain('migrateDefaultWorkspace')
  })

  it('分节说明不再承诺「用你最早添加的工作区」', () => {
    expect(dialog).not.toContain('系统会用你最早添加的工作区')
    expect(dialog).toContain('不会拿你添加的某个项目当默认')
    expect(localeEn).not.toContain('the workspace you added first')
    expect(localeEn).toContain('it never substitutes one of your added projects')
    // 主进程侧也不该再有「按列表顺序挑一个」的循环了。
    const ensure = store.slice(store.indexOf('async ensureDefaultWorkspace'))
    const body = ensure.slice(0, ensure.indexOf('alignStartupWorkspace'))
    expect(body).not.toContain('for (const candidate of this.state.workspaces)')
  })
})

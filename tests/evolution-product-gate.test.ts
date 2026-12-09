import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { evolutionEnabledFor } from '../src/shared/build-channel'
import {
  EVOLUTION_NOTICE_TOPICS,
  isEvolutionNoticeTopic,
} from '../src/shared/evolution'

/**
 * 产品版（production 通道）必须整套关闭自进化：入口、页签、徽标、通知都不该出现。
 *
 * 这些断言盯的是「分散在多处、改一处忘另一处」的那几处接线，不是实现细节：
 *   1. 通道判定只有 dev 为真；
 *   2. 主进程广播口会把进化类 notice 丢掉，并对外报 capabilities.evolution=false；
 *   3. 渲染层的三条进化事件分支（profile / evolution / self-heal）第一条就返回；
 *   4. 设置索引、进化页签、草稿徽标都跟着同一个布尔值走。
 */
const here = __dirname
const read = (...parts: string[]) =>
  readFileSync(path.join(here, '..', ...parts), 'utf8')

const mainIndex = read('src', 'main', 'index.ts')
const diagnostics = read('src', 'main', 'diagnostics.ts')
const settingsIpc = read('src', 'main', 'ipc', 'settings.ts')
const appTsx = read('src', 'renderer', 'src', 'App.tsx')
const settingsDialog = read(
  'src',
  'renderer',
  'src',
  'components',
  'SettingsDialog.tsx',
)
/** 设置索引与它的过滤规则搬到了这里：日常/专业模式同样靠它收窄。 */
const settingsSections = read('src', 'renderer', 'src', 'settings-sections.ts')
const mailNotifySettings = read(
  'src',
  'renderer',
  'src',
  'components',
  'MailNotifySettings.tsx',
)
const welcomePanels = read(
  'src',
  'renderer',
  'src',
  'components',
  'chat',
  'panels.tsx',
)
const messageRows = read(
  'src',
  'renderer',
  'src',
  'components',
  'chat',
  'message-rows.tsx',
)
const chatView = read('src', 'renderer', 'src', 'components', 'ChatView.tsx')
const runner = read('src', 'main', 'agent', 'runner.ts')
const moduleCheck = read('src', 'main', 'module-check.ts')
const reflectService = read('src', 'main', 'reflect', 'service.ts')

describe('构建通道决定自进化是否开放', () => {
  it('只有 dev 通道开放', () => {
    expect(evolutionEnabledFor('dev')).toBe(true)
    expect(evolutionEnabledFor('production')).toBe(false)
  })
})

describe('进化类通知主题名单', () => {
  it('覆盖反思 / supervisor / 自升级 / 模块自检 / 产出质量', () => {
    for (const topic of [
      'reflect',
      'supervisor',
      'evolve',
      'module-check',
      'quality',
    ]) {
      expect(EVOLUTION_NOTICE_TOPICS.has(topic as never)).toBe(true)
      expect(isEvolutionNoticeTopic(topic as never)).toBe(true)
    }
  })

  it('普通运行提示不算进化主题', () => {
    expect(isEvolutionNoticeTopic('run' as never)).toBe(false)
    expect(isEvolutionNoticeTopic(undefined)).toBe(false)
  })
})

describe('主进程在产品版拦下进化通知并对外报 capability=false', () => {
  it('broadcast 在门禁关闭时丢弃进化类 notice', () => {
    expect(diagnostics).toContain(
      "if (event.type === 'notice' && !evolutionEnabled() && isEvolutionNoticeTopic(event.topic))",
    )
  })

  it('手机握手拿到的是按通道派生的能力位', () => {
    expect(mainIndex).toContain(
      'capabilities: { ...DESKTOP_CAPABILITIES, evolution, personal: evolution }',
    )
    // 产品版不挂载手机侧这套处理器：手机端据此直接不发请求。
    expect(mainIndex).toContain('evolution: evolution\n        ? createEvolutionControls(')
    expect(mainIndex).toContain('evolve: evolution ? evolveControls : undefined')
    // 模块自检与内视同样只服务进化页签：产品版不挂处理器，手机直调会得到
    // 「不支持手机模块自检」，而不是先把设置打开、再扫一遍源码。
    expect(mainIndex).toContain('moduleCheck: evolution\n        ? {')
    expect(mainIndex).toContain(
      'selfCheck: evolution ? { run: () => collectSelfCheck() } : undefined',
    )
  })

  it('桌面设置的 bootstrap 也报同一个布尔值', () => {
    expect(settingsIpc).toContain('evolution: evolutionEnabled(),')
  })
})

describe('渲染层在产品版不显示进化入口与通知', () => {
  it('进化事件不再触发详情刷新或徽标', () => {
    for (const header of [
      'case "profile.changed": {',
      'case "evolution.changed": {',
      'case "self-heal.proposed": {',
    ]) {
      const start = appTsx.indexOf(header)
      expect(start, `${header} 不存在`).toBeGreaterThan(-1)
      // 取到下一个 case 为止：分支里第一条可能就是别的早退（工作区不匹配）。
      const nextCase = appTsx.indexOf('case "', start + header.length)
      const block = appTsx.slice(start, nextCase === -1 ? undefined : nextCase)
      expect(block, `${header} 缺少产品版早退`).toContain(
        'if (!evolutionEnabled) return;',
      )
    }
  })

  it('进化类 notice 与草稿徽标都跟同一个布尔值走', () => {
    expect(appTsx).toContain(
      'if (!evolutionEnabled && isEvolutionNoticeTopic(event.topic)) return;',
    )
    expect(appTsx).toContain('const draftProfileCount = evolutionEnabled')
  })

  it('后台自动链路也按同一个闸门短路', () => {
    // 只关界面不关后台的后果：产品版会在用户看不到任何开关的情况下自动复盘、
    // 占时自检并累积自愈提案。闸门放在服务内部（start/restart），因为定时器
    // 除了启动点还有「扫描结束」「改设置」两条重排路径，它们不经过 index.ts。
    expect(moduleCheck).toContain('if (!enabled || !evolutionEnabled()) {')
    // 改设置的写口也要拦：只拦定时器会留下「显示已开启、实际永远不跑」的状态。
    expect(moduleCheck).toContain(
      "if (!evolutionEnabled()) throw new Error('产品版不提供模块自检设置')",
    )
    expect(reflectService).toContain('if (!evolutionEnabled()) return')
    expect(mainIndex).toContain('evolution && appState.selfHeal\n')
    expect(runner).toContain('if (!review && settings.autoEvolve && evolutionEnabled()) {')
    expect(runner).toContain('if (!evolutionEnabled()) return')
  })

  it('设置索引与进化页签按开关收窄', () => {
    // 索引过滤已搬到 settings-sections：弹窗负责渲染，规则集中在一处。
    expect(settingsDialog).toContain('settingSections(evolutionEnabled, uiMode)')
    // 首帧深链也要先问一次可见性（产品版停在「进化」会开出空面板）。
    expect(settingsDialog).toContain(
      'settingSections(evolutionEnabled, settings.uiMode)',
    )
    expect(settingsDialog).toContain('{evolutionEnabled && evolutionTabs ? (')
    expect(settingsSections).toContain("entry.id === 'evolution'")
  })

  it('空态欢迎页不再宣传「自我进化」', () => {
    // 特性标签也属于入口：产品版唯一一处还被看到的进化字样就在这里。
    expect(welcomePanels).toContain('evolutionEnabled = true,')
    const start = welcomePanels.indexOf('{t("自我进化")}')
    expect(start).toBeGreaterThan(-1)
    // 该标签必须处在 `evolutionEnabled ?` 分支里，而不是无条件渲染。
    const guard = welcomePanels.lastIndexOf('evolutionEnabled ?', start)
    expect(guard).toBeGreaterThan(-1)
    expect(welcomePanels.slice(guard, start)).not.toContain(') : null}')
    // App → ChatView → Welcome 三段都要传同一个值，只改中间一层等于没改。
    expect(appTsx).toContain('evolutionEnabled={evolutionEnabled}')
    expect(chatView).toContain('evolutionEnabled={evolutionEnabled}')
    expect(chatView).toContain('evolutionEnabled: boolean')
  })

  it('消息行的「复盘」按钮在产品版不出现', () => {
    // 复盘写的是进化库；产品版没有那个落点，按钮与 App 侧调用一起关。
    expect(messageRows).toContain('{evolutionEnabled ? (')
    expect(appTsx).toContain('if (!evolutionEnabled) return 0;')
  })

  it('通知配置里的进化事件在产品版整个略过', () => {
    // 列表长度与「共 N 类」必须来自同一份过滤结果，否则会出现“列 7 项写 13 类”。
    expect(mailNotifySettings).toContain('notifyEventsFor(evolutionEnabled)')
    expect(mailNotifySettings).toContain('notifyEvents.map((entry, index) =>')
    expect(mailNotifySettings).toContain('v1: String(notifyEvents.length)')
    // 「已选 N 类」同理：按可见项交集来数。草稿里保留着进化类的勾选，
    // 直接数草稿长度会写出“列 7 项、已选 8 类”（产品版实测出现过）。
    expect(mailNotifySettings).toContain('countSelectedEvents(notifyEvents, draft.notifyEmailEvents)')
    expect(mailNotifySettings).toContain('v2: String(selectedVisibleCount)')
    expect(mailNotifySettings).not.toContain('v2: String(draft.notifyEmailEvents.length)')
    expect(settingsDialog).toContain('evolutionEnabled={evolutionEnabled}')
  })
})

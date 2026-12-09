import { describe, expect, it } from 'vitest'
import { renderMiniHostPage } from '../src/main/plugins/app-host-page'
import type { AppSpec } from '../src/main/plugins/app-spec'

/**
 * 宿主页（电脑内置浏览器里画小程序的那张页面）此前没有任何测试。
 *
 * 它整页是一段模板字符串：TypeScript 不会检查字符串里的 JS，写错一个引号
 * 也只有打开页面才知道。这里做两件事：
 * 1. 把内联脚本原样抽出来交给 `new Function` 解析——语法错会当场抛；
 * 2. 钉住手机端已有的能力（行内动作、date/switch 控件、列表搜索）在桌面侧
 *    也有对应实现，避免两端越改越不像。
 */

/**
 * 假 DOM 节点：fillItems 只用到 append / className / textContent / dataset 这几样。
 * 有了它就能直接断言「列表里到底多了几个分组标题」。
 */
interface FakeNode {
  className: string
  textContent: string
  children: FakeNode[]
  dataset: Record<string, string>
  classList: { toggle: (name: string) => boolean }
  append: (...nodes: FakeNode[]) => void
  addEventListener: (type: string, handler: (event: unknown) => void) => void
}

function makeNode(className = ''): FakeNode {
  const node: FakeNode = {
    className,
    textContent: '',
    children: [],
    dataset: {},
    classList: { toggle: () => false },
    append: (...nodes: FakeNode[]) => {
      node.children.push(...nodes)
    },
    addEventListener: () => {},
  }
  return node
}

function spec(overrides: Partial<AppSpec> = {}): AppSpec {
  return {
    id: 'demo',
    title: '演示应用',
    type: 'mini',
    description: '',
    icon: '',
    iconData: '',
    version: 1,
    home: { route: '/home', method: 'POST', body: {} },
    refreshSeconds: 0,
    actions: [
      {
        id: 'delete',
        label: '删除',
        route: '/delete',
        method: 'POST',
        confirm: '确认删除？',
        requestId: true,
        fields: [
          { key: 'id', label: '记录', type: 'select', required: true, hint: '', signed: false, options: [] },
        ],
      },
    ],
    ...overrides,
  } as AppSpec
}

function inlineScript(html: string): string {
  // 页里有多个 <script>，非贪婪逐个取，挑含 buildBody 的那个。
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1] ?? '')
  const found = blocks.find((block) => block.includes('function buildBody'))
  if (!found) throw new Error('宿主页里没有能跑的内联脚本')
  return found
}

/** 截出一个顶层函数：从它的声明到下一个列首 function。 */
function pickFunction(script: string, name: string): string {
  const start = script.indexOf(`function ${name}`)
  if (start < 0) throw new Error(`脚本里没有 ${name}`)
  const rest = script.slice(start + 1)
  const next = rest.search(/\nfunction /)
  return next < 0 ? script.slice(start) : script.slice(start, start + 1 + next)
}

/**
 * 从内联脚本里抽 `const NAME = ...` 一行（常量不包在函数里，pickFunction 拿不到）。
 * 抽的是脚本原样的那一行，所以测试注入的就是页面真正用的值。
 */
function pickConst(script: string, name: string): string {
  const line = script.split('\n').find((text) => text.trimStart().startsWith(`const ${name} =`))
  if (!line) throw new Error(`脚本里没有常量 ${name}`)
  return line.trim()
}

/**
 * 单独跑 buildBody / presetValueOf：它们依赖 todayIso / boundOf 两个纯函数与几个上限常量，
 * 一并拼进去。整段脚本顶层要碰 document，只有浏览器里能跑，所以不能整段执行。
 */
function loadPrefill(): {
  presetValueOf: (field: unknown, presets: unknown) => unknown
} {
  const script = inlineScript(renderMiniHostPage(spec()))
  const source = pickFunction(script, 'presetValueOf')
  return new Function(`${source}\nreturn { presetValueOf }`)()
}

function loadBuildBody(): {
  buildBody: (action: unknown, values: unknown, requestId?: string) => Record<string, unknown>
} {
  const script = inlineScript(renderMiniHostPage(spec()))
  const source = [
    pickConst(script, 'MAX_MONEY_CENTS'),
    pickConst(script, 'MAX_NUMBER'),
    ...['isDateString', 'isDateTimeStamp', 'todayIso', 'boundOf', 'optionsFor', 'buildBody'].map((name) =>
      pickFunction(script, name)
    ),
  ].join('\n')
  return new Function(`${source}\nreturn { buildBody }`)()
}

/** 行级预填清洗：与手机端 presetValues 同判据。 */
function loadPresetValues(): { presetValues: (source: unknown) => Record<string, unknown> } {
  const script = inlineScript(renderMiniHostPage(spec()))
  const source = [
    pickConst(script, 'MAX_PRESETS'),
    // presetValues 会把字符串截到 PRESET_TEXT_MAX，抽函数时两个常量都得带上。
    pickConst(script, 'PRESET_TEXT_MAX'),
    pickFunction(script, 'presetValues'),
  ].join('\n')
  return new Function(`${source}\nreturn { presetValues }`)()
}

/** 自动刷新的间隔计算：与手机端同名函数必须给出同一个数。 */
function loadRefreshDelay(): { refreshDelay: (seconds: unknown) => number } {
  const script = inlineScript(renderMiniHostPage(spec()))
  const source = pickFunction(script, 'refreshDelay')
  return new Function(`${source}\nreturn { refreshDelay }`)()
}

/** datetime 两种写法的互换：控件用 `2026-01-31T14:30`，协议用空格。 */
function loadStampConvert(): {
  stampToControl: (raw: unknown) => string
  stampFromControl: (raw: unknown) => string
} {
  const script = inlineScript(renderMiniHostPage(spec()))
  const source = ['isDateTimeStamp', 'stampToControl', 'stampFromControl']
    .map((name) => pickFunction(script, name))
    .join('\n')
  return new Function(`${source}\nreturn { stampToControl, stampFromControl }`)()
}

describe('mini 应用宿主页', () => {
  it('内联脚本语法可解析，不会因为拼错引号打开就白屏', () => {
    const html = renderMiniHostPage(spec())
    expect(() => new Function(inlineScript(html))).not.toThrow()
  })

  it('业务文本一律走 textContent，不把插件返回值拼进 HTML', () => {
    const html = renderMiniHostPage(spec({ title: '演示<b>应用</b>' }))
    // 标题是<b> 时必须被转义，否则插件一句 title 就能在宿主页面里插标签。
    expect(html).toContain('&lt;b&gt;')
    expect(html).not.toContain('演示<b>应用</b>')
  })

  it('手机端有的控件与交互，桌面宿主页也有一份', () => {
    const html = renderMiniHostPage(spec())
    // 行内动作：列表行自带按钮，预填这条记录的标识。
    expect(html).toContain('item-actions')
    expect(html).toContain('dataset.rowAction')
    expect(html).toContain('dataset.rowValues')
    // 字段类型：日期与开关不能掉进文本框。
    expect(html).toContain("input.type = 'date'")
    // 日期时间在桌面就是原生 datetime-local：手机端拆成日历+时钟，跳的是一样的两下。
    expect(html).toContain("input.type = 'datetime-local'")
    expect(html).toContain('stampFromControl(element.value)')
    expect(html).toContain("input.type = 'checkbox'")
    // 列表搜索：只在已拿到的这批里过滤。
    expect(html).toContain('function filterItems')
    expect(html).toContain('search-input')
    // 行级确认语优先于动作级。
    expect(html).toContain('dataset.confirm')
  })

  it('行内动作与手机端同一个上限：一行最多三个', () => {
    const html = renderMiniHostPage(spec())
    // 插件返回十个行内动作时手机端砍到三个，电脑端必须同口径，
    // 否则同一份 app.json 在两端看到的按钮数量不一样，用户以为少画了。
    expect(html).toContain('const MAX_ITEM_ACTIONS = 3')
    expect(html).toContain('rowActions.slice(0, MAX_ITEM_ACTIONS)')
  })

  it('提交体按字段类型转换：开关发布尔，日期原样，金额转分', () => {
    const { buildBody } = loadBuildBody()
    const action = {
      id: 'save',
      fields: [
        { key: 'followUp', type: 'switch' },
        { key: 'visitDate', type: 'date' },
        { key: 'cents', type: 'money' },
        { key: 'note', type: 'text' },
      ],
    }
    expect(buildBody(action, { followUp: false, visitDate: '2026-12-03', cents: '12.5', note: ' 复诊 ' })).toEqual({
      followUp: false,
      visitDate: '2026-12-03',
      cents: 1250,
      note: '复诊',
    })
    // 日期形状不对要当场拒绝，而不是把一个看着像日期的字符串发给插件。
    expect(() => buildBody(action, { visitDate: '2026/12/03' })).toThrow(/要选一个日期/)
  })

  it('没有行级预填时用 app.json 的 default，行级值又比 default 优先', () => {
    const { presetValueOf } = loadPrefill()
    const times = { key: 'times', type: 'number', default: 1 }
    const note = { key: 'note', type: 'text', default: '常规洗牙' }
    // 数字型 default 也要能预填：输入框只认字符串，这里统一转成字符串。
    expect(presetValueOf(times, undefined)).toBe(1)
    expect(presetValueOf(note, undefined)).toBe('常规洗牙')
    // 行级预填更具体（删张三那条），不能被 default 盖掉。
    expect(presetValueOf(note, { note: '删除误录' })).toBe('删除误录')
    // 没写 default 就不能凭空造一个值。
    expect(presetValueOf({ key: 'v', type: 'text' }, undefined)).toBe(undefined)
  })

  it('字段上下界与手机端同判据：日期 today 不充未来，数字不越界', () => {
    const { buildBody } = loadBuildBody()
    const action = {
      id: 'save',
      fields: [
        { key: 'age', type: 'number', min: 0, max: 150 },
        { key: 'visitDate', type: 'date', max: 'today' },
      ],
    }
    // min: 0 显式允许 0：不到一岁就是 0 岁，不能被「不能是 0」误拦。
    expect(buildBody(action, { age: '0', visitDate: '2020-01-01' })).toEqual({
      age: 0,
      visitDate: '2020-01-01',
    })
    expect(() => buildBody(action, { age: '151' })).toThrow(/不能大于 150/)
    expect(() => buildBody(action, { age: '-1' })).toThrow(/不能是负数/)
    // max: 'today' 在运行时才换算，明天再跑这条也仍然成立。
    const tomorrow = new Date(Date.now() + 36 * 3600 * 1000)
    const future = new Date(tomorrow.getTime() - tomorrow.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 10)
    expect(() => buildBody(action, { visitDate: future })).toThrow(/不能晚于/)
    // 没写上下界的字段不能被区间逻辑误伤。
    expect(() => buildBody({ fields: [{ key: 'note', type: 'text' }] }, { note: '随便' })).not.toThrow()
  })

  it('refreshSeconds 在桌面宿主页真接上了定时器，且与手机端同一下限', () => {
    const html = renderMiniHostPage(spec({ refreshSeconds: 30 }))
    // 声明了就必须有个消费方，否则 app.json 里的这个键等于写了没人看。
    expect(html).toContain('function startAutoRefresh')
    expect(html).toContain('startAutoRefresh();')
    // 后台标签页、表开着、上一次还在读时不能换掉列表。
    expect(html).toContain("document.visibilityState === 'hidden'")
    expect(html).toContain("classList.contains('open')")

    const { refreshDelay } = loadRefreshDelay()
    expect(refreshDelay(0)).toBe(0)
    expect(refreshDelay(1)).toBe(5000)
    expect(refreshDelay(30)).toBe(30000)
  })

  it('幂等键在整张表单里只生成一次，重试不会变成第二笔', () => {
    const { buildBody } = loadBuildBody()
    const action = { id: 'consume', requestId: true, fields: [{ key: 'cents', type: 'money' }] }
    // 同一个键传两次（= 超时后用户又点了一次）必须带同一个 requestId。
    const first = buildBody(action, { cents: '35' }, 'rid-1')
    const retry = buildBody(action, { cents: '35' }, 'rid-1')
    expect(first.requestId).toBe('rid-1')
    expect(retry.requestId).toBe('rid-1')
    // 没传时不报错，但也只能算一个临时键（不静默丢掉这个字段）。
    expect(typeof (buildBody(action, { cents: '35' }) as { requestId?: string }).requestId).toBe('string')
    // 没声明 requestId 的动作不该多带一个字段给插件。
    expect(buildBody({ fields: [{ key: 'note', type: 'text' }] }, { note: 'x' }, 'rid-1')).toEqual({ note: 'x' })
  })

  it('金额与数量有上限，与手机端同一组数字', () => {
    const { buildBody } = loadBuildBody()
    // 手机端 MAX_MONEY_CENTS = 10000000000 分（1 亿元）：超了就是填错了。
    expect(() => buildBody({ fields: [{ key: 'cents', type: 'money' }] }, { cents: '200000000' })).toThrow(/太大了/)
    expect(() => buildBody({ fields: [{ key: 'count', type: 'number' }] }, { count: '1000001' })).toThrow(/太大了/)
    // 上限之内照常转成分，不能被上限误伤。
    expect(buildBody({ fields: [{ key: 'cents', type: 'money' }] }, { cents: '88.5' })).toEqual({ cents: 8850 })
  })

  it('日期时间是一个值：控件给 T 写法，发给插件的是空格写法', () => {
    const { stampToControl, stampFromControl } = loadStampConvert()
    // 控件只认 `YYYY-MM-DDTHH:mm`；协议只认 `YYYY-MM-DD HH:mm`。
    // 只在两处转换，别控件与提交各猜一次，否则「约 14:30 存成 14:30T」。
    expect(stampToControl('2026-01-31 14:30')).toBe('2026-01-31T14:30')
    expect(stampFromControl('2026-01-31T14:30')).toBe('2026-01-31 14:30')
    // 半成品（只有日期）、假日期都不当成合法时刻。
    expect(stampToControl('2026-01-31')).toBe('')
    expect(stampToControl('2026-02-30 14:30')).toBe('')
    expect(stampFromControl('')).toBe('')
  })

  it('提交时日期时间要填完两半，且带上下界时按时刻比较', () => {
    const { buildBody } = loadBuildBody()
    const action = {
      id: 'book',
      fields: [{ key: 'at', type: 'datetime', min: '2026-01-01 08:00', max: '2026-12-31 20:00' }],
    }
    expect(buildBody(action, { at: '2026-03-05 14:30' })).toEqual({ at: '2026-03-05 14:30' })
    // 只选日期或只选时刻都算没填完：插件收到「当天零点」会是另一层含义。
    expect(() => buildBody(action, { at: '2026-03-05' })).toThrow(/要选日期和时间/)
    expect(() => buildBody(action, { at: '14:30' })).toThrow(/要选日期和时间/)
    // 假日期不能被 Date 静默进位。
    expect(() => buildBody(action, { at: '2026-02-30 09:00' })).toThrow(/要选日期和时间/)
    // 上下界是完整时刻，不能只比日期。
    expect(() => buildBody(action, { at: '2026-12-31 21:00' })).toThrow(/不能晚于/)
  })

  it('日期要真实存在：2026-02-30 不会被静默进位成 3 月 2 日', () => {
    const { buildBody } = loadBuildBody()
    const action = { fields: [{ key: 'visitDate', type: 'date' }] }
    // 预填值来自插件时绕过了日期控件，所以这里必须回读一次日历。
    expect(() => buildBody(action, { visitDate: '2026-02-30' })).toThrow(/要选一个日期/)
    // 闰年 2 月 29 日是真日子，不能被误拦。
    expect(buildBody(action, { visitDate: '2024-02-29' })).toEqual({ visitDate: '2024-02-29' })
  })

  it('行级预填只收标量：对象被丢掉，最多十个键、单个 400 字', () => {
    const { presetValues } = loadPresetValues()
    expect(presetValues({ id: 'a1', times: 1, note: 'x', nested: { a: 1 }, list: ['a'] })).toEqual({
      id: 'a1',
      times: '1',
      note: 'x',
    })
    // 上限等于一个表单能声明的字段数（MAX_APP_FIELDS = 10）：少一个就会让
    // 十个字段的记录改不全，超出的字段安静地空着，用户提交后旧值被清掉。
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`k${index}`, index]))
    expect(Object.keys(presetValues(many))).toHaveLength(10)
    // 主诉、诊断本来就收到 400 字：预填时截到 64 字等于「后半句没了」。
    expect(String(presetValues({ note: 'x'.repeat(600) }).note)).toHaveLength(400)
  })

  it('row 动作不上底部按钮条，但行内点开仍能拿到它的定义', () => {
    // 这类动作靠行级预填拿记录标识，摆在底部点开只会报一句「缺少记录标识」。
    const html = renderMiniHostPage(
      spec({
        actions: [
          {
            id: 'edit',
            label: '编辑',
            route: '/edit',
            method: 'POST',
            scope: 'row',
            confirm: '',
            requestId: false,
            fields: [
              { key: 'id', label: '', type: 'hidden', required: false, hint: '', signed: false, options: [] },
            ],
          },
          {
            id: 'add',
            label: '新增',
            route: '/add',
            method: 'POST',
            scope: 'all',
            confirm: '',
            requestId: false,
            fields: [],
          },
        ],
      } as Partial<AppSpec>),
    )
    expect(html).toContain('data-action-id="add"')
    expect(html).not.toContain('data-action-id="edit"')
    // 但行内按钮要能找到定义（含 scope），否则点了没反应。
    expect(html).toContain('"id":"edit"')
    expect(html).toContain('"scope":"row"')
  })

  it('hidden 字段不画控件也不画标签，但留一个 type=hidden 的 input 收值', () => {
    const html = renderMiniHostPage(spec())
    expect(html).toContain("if (field.type === 'hidden') {")
    expect(html).toContain("hidden.type = 'hidden'")
    expect(html).toContain('hidden.name = field.key')
    // 焦点不能落在一个看不见的 input 上，否则光标像凭空消失；
    // 也不能落在已有预填值的控件上（从「补病史」进来时第一个控件是下拉）。
    expect(html).toContain(`form.querySelectorAll('input:not([type="hidden"]),select,textarea')`)
    expect(html).toContain('!filled.has(field.name) && field.tagName !== "SELECT"')
    // 已经预填了值的控件也算填过，否则光标会停在日期这种默认就有值的框上。
    expect(html).toContain('field.value !== "" && field.value !== null')
  })

  it('搜索零命中时给出与手机端同一句空态，而不是留一片空白', () => {
    const html = renderMiniHostPage(spec())
    expect(html).toContain('没有匹配的记录')
    expect(html).toContain('换个关键词试试，或者清空搜索。')
  })

  it('提交期间挡住第二次点击：慢网络下不会变成两笔', () => {
    const html = renderMiniHostPage(spec())
    expect(html).toContain('if (submitting) return;')
    expect(html).toContain('button.disabled = true')
    expect(html).toContain('button.disabled = false')
  })

  it('视图文案按手机端同一组长度收敛，超长字符串不会撑爆一行', () => {
    const html = renderMiniHostPage(spec())
    expect(html).toContain('itemTitle: 120')
    expect(html).toContain('itemSub: 200')
    expect(html).toContain('itemAmount: 40')
    expect(html).toContain('actionLabel: 20')
    expect(html).toContain('const MAX_PRESETS = 10')
  })

  it('行内动作只认 app.json 声明过的 id：插件写错 id 不会多一个点下去报错的按钮', () => {
    const html = renderMiniHostPage(spec())
    expect(html).toContain('const known = new Set((spec.actions || []).map((act) => act.id))')
    expect(html).toContain('known.has(act.action)')
  })

  it('没有标题的列表行与空汇总项不画：与手机端 normalizeHome 的过滤同一判据', () => {
    const html = renderMiniHostPage(spec())
    expect(html).toContain('clip(item.title, LIMIT.itemTitle)')
    expect(html).toContain('clip(item.label, LIMIT.summaryLabel) && clip(item.value, LIMIT.summaryValue)')
  })

  it('搜索词存在模块变量里：自动刷新重画列表后不会被清掉，也不在用户搜索中途偷偷换数据', () => {
    const html = renderMiniHostPage(spec())
    expect(html).toContain('searchInput.value = searchKeyword')
    expect(html).toContain('if (searchKeyword) return;')
    // 记录少到不需要搜索框时必须把这个词丢掉，否则刷新会被永久挂住。
    expect(html).toContain("searchKeyword = '';")
  })

  /** 把一段源码拼起来执行：宿主页整段碰 document，只能抽单函数跑。 */
  function loadHomeBody(): {
    homeBody: (home: unknown, options: unknown) => Record<string, unknown>
  } {
    const script = inlineScript(renderMiniHostPage(spec()))
    const source = [
      pickConst(script, 'PAGE_SIZE'),
      pickConst(script, 'MAX_PAGE_SIZE'),
      // homeBody 会把关键词截到 KEYWORD_MAX，抽函数时这个常量得一起带上。
      pickConst(script, 'KEYWORD_MAX'),
      pickFunction(script, 'pageSizeOf'),
      pickFunction(script, 'homeBody'),
    ].join('\n')
    return new Function(`${source}\nreturn { homeBody }`)()
  }

  it('首页请求体与手机端 homeBody 同一判据：总带 limit，offset 只在翻页时发', () => {
    const { homeBody } = loadHomeBody()
    expect(homeBody({ body: { scope: 'mine' } }, {})).toEqual({ scope: 'mine', limit: 20 })
    expect(homeBody({ pageSize: 50 }, { offset: 50 })).toEqual({ limit: 50, offset: 50 })
    // 页大小越界与乱写都收敛到协议区间内，插件不会被一个离谱的 limit 拖死。
    expect(homeBody({ pageSize: 9999 }, {})).toEqual({ limit: 100 })
    expect(homeBody({ pageSize: -3 }, {})).toEqual({ limit: 20 })
    expect(homeBody({ pageSize: 'abc' }, {})).toEqual({ limit: 20 })
    // 第一页不带 offset：插件把「没有 offset」当 0 看。
    expect(homeBody({}, { offset: 0 })).toEqual({ limit: 20 })
  })

  it('只有声明了 home.search 才把关键词发给插件：没声明时发了也不会生效，却会误以为搜到了全量', () => {
    const { homeBody } = loadHomeBody()
    expect(homeBody({}, { keyword: '张' })).toEqual({ limit: 20 })
    expect(homeBody({ search: true }, { keyword: ' 张 ' })).toEqual({ limit: 20, keyword: '张' })
    // 空关键词不占一个键：插件看到 keyword='' 会当成「有条件」，搜出零条。
    expect(homeBody({ search: true }, { keyword: '   ' })).toEqual({ limit: 20 })
  })

  it('翻页只累加 items，汇总以新一页为准（不相加）', () => {
    const script = inlineScript(renderMiniHostPage(spec()))
    const source = pickFunction(script, 'mergeHome')
    const { mergeHome } = new Function(`${source}\nreturn { mergeHome }`)()
    const merged = mergeHome(
      { items: [{ title: 'a' }], summary: [{ label: '今日', value: '1' }], more: true },
      { items: [{ title: 'b' }], summary: [{ label: '今日', value: '2' }], more: false }
    )
    expect(merged.items).toEqual([{ title: 'a' }, { title: 'b' }])
    expect(merged.summary).toEqual([{ label: '今日', value: '2' }])
    expect(merged.more).toBe(false)
    // 没有上一页时按第一页处理，不能凭空造一个空 items。
    expect(mergeHome(null, { items: [{ title: 'x' }] }).items).toEqual([{ title: 'x' }])
  })

  /** 本地搜索：与手机端 filterItems 是同一套字段。 */
  function loadFilterItems(): {
    filterItems: (items: unknown, keyword: unknown) => Array<{ title?: string }>
  } {
    const script = inlineScript(renderMiniHostPage(spec()))
    return new Function(`${pickFunction(script, 'filterItems')}\nreturn { filterItems }`)()
  }

  it('本地搜索也搜展开区里的详情：手机号、诊断这些标题里没有的字段', () => {
    const { filterItems } = loadFilterItems()
    const items = [
      { title: '张三', sub: '2026-12-03 咳嗽', fields: [{ label: '手机号', value: '13800001111' }] },
      { title: '李四', sub: '2026-12-03 复诊', fields: [{ label: '诊断处理', value: '慢性咽炎' }] },
    ]
    // 只搜标题/副标题的话这两条都找不到，而它们正是用户会拿来搜的内容。
    expect(filterItems(items, '1380000').map((item) => item.title)).toEqual(['张三'])
    expect(filterItems(items, '咽炎').map((item) => item.title)).toEqual(['李四'])
    // 空词不过滤，大小写不敏感。
    expect(filterItems(items, '  ')).toHaveLength(2)
    expect(filterItems(items, '李四')).toHaveLength(1)
  })

  it('带详情的行才可展开，展开区与详情标签都在脚本里', () => {
    const html = renderMiniHostPage(spec())
    for (const marker of ['item-detail', 'item-caret', '.item.open .item-detail', 'MAX_ITEM_FIELDS = 12']) {
      expect(html).toContain(marker)
    }
    // 点行内动作不能同时把详情收起来。
    expect(html).toContain("target.closest('.item-actions')")
  })

  /**
   * 真实跑一遍 fillItems：给它一个最小假 DOM，看它到底往列表里追加了什么。
   *
   * 只用字符串匹配「脚本里有 item-group」并不能证明分组真的只画一次，
   * 而分组标题画重了会让同一组在列表里出现两次。
   */
  function loadFillItems(): {
    fillItems: (list: FakeNode, items: unknown[]) => void
  } {
    const script = inlineScript(renderMiniHostPage(spec()))
    // 从 function el 到 serverSearchNow 之前是一段自包含的区：常量、toneOf、
    // itemFields、fillItems 全在里面，逐个 pick 会重复声明同名常量（实载报
    // "Identifier 'MAX_ITEM_ACTIONS' has already been declared"）。
    const start = script.indexOf('function el(')
    const end = script.indexOf('function serverSearchNow(')
    if (start < 0 || end <= start) throw new Error('宿主页脚本结构变了，取不到列表渲染区')
    const source = `const spec = window.__PILOT_APP_SPEC__;\n${script.slice(start, end)}`
    const factory = new Function('document', 'window', `${source}\nreturn { fillItems }`)
    return factory({ createElement: (tag: string) => makeNode(tag) }, { __PILOT_APP_SPEC__: spec({ actions: [] }) })
  }

  it('加载更多失败后按钮解回来：断一次网不应让剩下的记录永远拉不到', () => {
    const html = renderMiniHostPage(spec())
    // refresh 必须把成败告诉调用方，否则按钮无从知道该不该解回来。
    expect(html).toContain('if (loadingHome) return false;')
    expect(html).toContain('const ok = await refresh({ append: true });')
    expect(html).toContain('if (!ok) more.disabled = false;')
  })

  it('分组标题按「与前一条不同」只画一次，翻页重复的组会重画', () => {
    const { fillItems } = loadFillItems()
    const list = makeNode('div')
    fillItems(list, [
      { title: '张三', group: '2026-12-03' },
      { title: '李四', group: '2026-12-03' },
      { title: '王五', group: '2026-12-02' },
      // 翻页接上来的同一天：与上一条不同，应当重新给一个标题。
      { title: '赵六', group: '2026-12-03' },
      // 没写 group 的记录不分段，不能凭空画一个空标题。
      { title: '孙七' },
    ])
    const groups = list.children.filter((node) => node.className === 'item-group').map((node) => node.textContent)
    expect(groups).toEqual(['2026-12-03', '2026-12-02', '2026-12-03'])
    // 行本身一条不能少：加分组不能把记录吃掉。
    expect(list.children.filter((node) => node.className.startsWith('item '))).toHaveLength(5)
  })
})

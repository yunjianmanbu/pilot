import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AppSpecError,
  listAppDirs,
  parseAppSpec,
  readAppSpec,
  writeAppIcon,
  writeAppUrl,
  importAppIconImage,
  MAX_APP_ACTIONS,
  MAX_APP_FIELDS,
  MAX_APP_ICON_BYTES,
  MAX_APP_ICON_TEXT,
  MAX_APP_SPEC_BYTES,
  MAX_APP_URL_CHARS,
} from '../src/main/plugins/app-spec'

/**
 * app.json 是手机端唯一的界面来源：手机端不加载 HTML，只按这份声明渲染
 * 原生组件。所以「写错一行」的后果不是界面难看，而是手机端照着错的东西
 * 去调接口。这里逐个钉住会被拒绝的写法，避免错误被解析成「看起来能用」。
 */

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-app-spec-'))
  cleanups.push(dir)
  return dir
}

function minimal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'demo',
    title: '示例',
    home: { route: 'home' },
    ...overrides,
  }
}

describe('parseAppSpec', () => {
  it('parses the ledger app.json that ships with the app', async () => {
    const bundle = join(__dirname, '..', 'builtin-apps', 'ledger')
    const text = await readFile(join(bundle, 'app.json'), 'utf8')
    const spec = parseAppSpec(JSON.parse(text), 'ledger')

    expect(spec.id).toBe('ledger')
    expect(spec.title).toBe('储值台账')
    // pageSize 0 = 没声明，客户端按默认 20；search false = 没声明搜索。
    // 两个字段总是补齐，调用方不用各自处理 undefined。
    expect(spec.home).toEqual({ route: 'home', method: 'POST', body: {}, search: false, pageSize: 0 })
    // 五个动作就是手机端底部那排按钮：少一个用户就记不了对应的账。
    expect(spec.actions.map((action) => action.id)).toEqual([
      'consume',
      'recharge',
      'card',
      'project',
      'adjust',
    ])
    const consume = spec.actions.find((action) => action.id === 'consume')
    expect(consume?.route).toBe('consume')
    expect(consume?.requestId).toBe(true)
    // 金额字段是「元」，类型必须是 money：手机端据此换算成插件要的「分」。
    expect(consume?.fields.find((field) => field.key === 'cents')?.type).toBe('money')
    expect(consume?.fields.find((field) => field.key === 'cardId')?.required).toBe(true)
    const adjust = spec.actions.find((action) => action.id === 'adjust')
    expect(adjust?.fields.find((field) => field.key === 'cents')?.signed).toBe(true)
  })

  it('defaults the home method to POST and drops an unknown body shape to an error', () => {
    const spec = parseAppSpec(minimal())
    expect(spec.home.method).toBe('POST')
    expect(spec.actions).toEqual([])
    expect(spec.refreshSeconds).toBe(0)
    // body 不是对象时报错而不是静默丢掉：插件会按错误的入参执行。
    expect(() => parseAppSpec(minimal({ home: { route: 'home', body: [] } }))).toThrow(AppSpecError)
  })

  it('refreshSeconds 只向「更慢」收敛：0 仍然是 0，1~4 秒拉到 5 秒', () => {
    const auto = (seconds: number) => parseAppSpec(minimal({ refreshSeconds: seconds })).refreshSeconds
    // 0 是「我自己点刷新」，不能被钳成 5——那会变成用户没要求的轮询。
    expect(auto(0)).toBe(0)
    // 1 秒等于每页每秒戳一次插件，下限抬到 5 秒。
    expect(auto(1)).toBe(5)
    expect(auto(4)).toBe(5)
    // 已经够慢的原样保留，不要顺手改插件写下的值。
    expect(auto(5)).toBe(5)
    expect(auto(30)).toBe(30)
  })

  it('rejects an id that does not match the plugin directory', () => {
    expect(() => parseAppSpec(minimal(), 'other')).toThrow(/does not match plugin/)
  })

  it('rejects a multi-segment route', () => {
    // 插件的 ROUTE_PATH_PATTERN 只认单段小写；这里放行就等于允许拼任意路径。
    expect(() => parseAppSpec(minimal({ home: { route: 'cards/1' } }))).toThrow(/single lowercase segment/)
  })

  it('rejects duplicate action ids and duplicate field keys', () => {
    const action = { id: 'consume', route: 'consume', fields: [{ key: 'cents' }] }
    expect(() =>
      parseAppSpec(minimal({ actions: [action, { ...action }] })),
    ).toThrow(/duplicate action/)

    expect(() =>
      parseAppSpec(minimal({ actions: [{ id: 'consume', route: 'consume', fields: [{ key: 'a' }, { key: 'a' }] }] })),
    ).toThrow(/duplicate key/)
  })

  it('rejects an unknown field type and too many actions or fields', () => {
    // image 是合法类型（拍报告单），这里要用一个字典里确实没有的类型，
    // 否则这条断言会因为「image 被接受了」而失败，而不是因为校验没生效。
    expect(() =>
      parseAppSpec(minimal({ actions: [{ id: 'x', route: 'x', fields: [{ key: 'a', type: 'file' }] }] })),
    ).toThrow(/type must be one of/)

    const withImage = parseAppSpec(
      minimal({ actions: [{ id: 'x', route: 'x', fields: [{ key: 'photo', type: 'image' }] }] }),
    )
    expect(withImage.actions[0]?.fields[0]?.type).toBe('image')

    const actions = Array.from({ length: MAX_APP_ACTIONS + 1 }, (_, index) => ({
      id: `a${index}`,
      route: `a${index}`,
    }))
    expect(() => parseAppSpec(minimal({ actions }))).toThrow(new RegExp(`more than ${MAX_APP_ACTIONS}`))

    const fields = Array.from({ length: MAX_APP_FIELDS + 1 }, (_, index) => ({ key: `f${index}` }))
    expect(() =>
      parseAppSpec(minimal({ actions: [{ id: 'x', route: 'x', fields }] })),
    ).toThrow(new RegExp(`more than ${MAX_APP_FIELDS}`))
  })

  it('hidden 字段与 row 动作成套使用：没有预填载体就装不上', () => {
    const editAction = (fields: unknown[], extra: Record<string, unknown> = {}) => () =>
      parseAppSpec(
        minimal({
          actions: [
            { id: 'edit', route: 'edit', scope: 'row', fields, ...extra },
            // row 动作还得有行内入口，否则声明的 scope 无从生效。
            { id: 'list', route: 'list' },
          ],
        }),
      )

    // hidden 是行内动作的记录标识载体：它的值只来自行级预填，两端都不画控件。
    const ok = editAction([{ key: 'id', type: 'hidden' }, { key: 'note' }])()
    expect(ok.actions[0]?.scope).toBe('row')
    expect(ok.actions[0]?.fields?.[0]?.type).toBe('hidden')
    // 默认 scope 是 all：老 app.json 不用改就能继续跑。
    expect(ok.actions[1]?.scope).toBe('all')

    // row 动作没有 hidden 字段 → 点了必然「缺少记录标识」，安装时就拒。
    expect(editAction([{ key: 'note' }])).toThrow(/needs at least one hidden field/)
    // hidden 没有控件：候选与正负号无处生效，写了就是作者的笔误。
    expect(
      editAction([{ key: 'id', type: 'hidden', options: [{ value: 'a', label: 'A' }] }]),
    ).toThrow(/options is not supported on hidden fields/)
    expect(editAction([{ key: 'id', type: 'hidden', signed: true }])).toThrow(
      /signed is not supported on hidden fields/,
    )
    // scope 只认这两个词：写错一个字母就让动作从底部消失，不报错更难查。
    expect(editAction([{ key: 'id', type: 'hidden' }], { scope: 'global' })).toThrow(
      /scope must be "all" or "row"/,
    )
  })

  it('rejects a missing title so a page never renders without a header', () => {
    expect(() => parseAppSpec(minimal({ title: '' }))).toThrow(/title is required/)
  })

  it('接受能自圆其说的 default，并拒绝与类型/候选/区间矛盾的值', () => {
    const withField = (field: Record<string, unknown>): Record<string, unknown> =>
      minimal({ actions: [{ id: 'save', route: 'save', fields: [{ key: 'v', ...field }] }] })
    const fieldsOf = (field: Record<string, unknown>) =>
      parseAppSpec(withField(field)).actions[0]?.fields?.[0]

    expect(fieldsOf({ type: 'number', min: 0, max: 150, default: 1 })).toMatchObject({ default: 1 })
    expect(fieldsOf({ type: 'money', default: 12.345 })).toMatchObject({ default: 12.35 })
    expect(fieldsOf({ type: 'date', max: 'today', default: 'today' })).toMatchObject({ default: 'today' })
    expect(fieldsOf({ type: 'switch', default: true })).toMatchObject({ default: true })
    // select 写空串 = 刻意不预选（性别、科室这种不该替用户猜的字段）。
    expect(
      fieldsOf({ type: 'select', options: [{ value: '男', label: '男' }], default: '' }),
    ).toMatchObject({ default: '' })

    // 预填一个提交必被拒的值，比不预填更糟，所以安装时就报错。
    expect(() => parseAppSpec(withField({ type: 'number', max: 10, default: 50 }))).toThrow(/above max/)
    expect(() => parseAppSpec(withField({ type: 'number', min: 3, default: 1 }))).toThrow(/below min/)
    expect(() =>
      parseAppSpec(withField({ type: 'select', options: [{ value: 'a', label: 'A' }], default: 'b' })),
    ).toThrow(/must match one of options/)
    expect(() => parseAppSpec(withField({ type: 'date', default: '2026-02-30' }))).toThrow(/must be a date/)
    expect(() => parseAppSpec(withField({ type: 'switch', default: 'yes' }))).toThrow(/true or false/)
    expect(() => parseAppSpec(withField({ type: 'number', default: 1.5 }))).toThrow(/integer/)
  })

  it('parses min/max on number, money and date fields and normalizes money to 元', () => {
    const spec = parseAppSpec(
      minimal({
        actions: [
          {
            id: 'save',
            route: 'save',
            fields: [
              { key: 'age', type: 'number', min: 0, max: 150 },
              // 金额按元写，多写的位归一而不是拒绝：插件模板里常手算成 12.345。
              { key: 'cents', type: 'money', min: '1.5', max: 1000.999 },
              { key: 'visitDate', type: 'date', min: '2020-01-01', max: 'today' },
              // 没写就是没限制，不能凭空给个默认上下界。
              { key: 'note', type: 'text' },
            ],
          },
        ],
      }),
    )
    const fields = spec.actions[0]?.fields ?? []
    expect(fields.find((field) => field.key === 'age')).toMatchObject({ min: 0, max: 150 })
    expect(fields.find((field) => field.key === 'cents')).toMatchObject({ min: 1.5, max: 1001 })
    expect(fields.find((field) => field.key === 'visitDate')).toMatchObject({
      min: '2020-01-01',
      max: 'today',
    })
    expect(fields.find((field) => field.key === 'note')?.min).toBeUndefined()
  })

  it('rejects bounds that cannot work: wrong type, reversed range, fake date', () => {
    const withField = (field: Record<string, unknown>): Record<string, unknown> =>
      minimal({ actions: [{ id: 'save', route: 'save', fields: [{ key: 'v', ...field }] }] })

    // 声明在 text 上不生效，只会在提交时才发理；安装时就报错更好查。
    expect(() => parseAppSpec(withField({ type: 'text', min: 1 }))).toThrow(/only supported on/)
    // number 的上下界必须是整数，否则用户永远碰不到边界。
    expect(() => parseAppSpec(withField({ type: 'number', min: 1.5 }))).toThrow(/must be an integer/)
    // 下界大于上界：永远填不进去。
    expect(() => parseAppSpec(withField({ type: 'number', min: 10, max: 5 }))).toThrow(/max must not be smaller/)
    expect(() => parseAppSpec(withField({ type: 'date', min: '2026-06-01', max: '2026-05-01' }))).toThrow(
      /must not be earlier/,
    )
    // 2 月 30 日不是真实存在的一天，不能交给 new Date 静默进位。
    expect(() => parseAppSpec(withField({ type: 'date', min: '2026-02-30' }))).toThrow(/must be a date/)
    // min: null 与没写等价：插件模板里空值常写成 null。
    expect(() => parseAppSpec(withField({ type: 'number', min: null, max: null }))).not.toThrow()
  })

  it('datetime 的上下界必须是完整时刻，不接受 today 或纯日期', () => {
    const withField = (field: Record<string, unknown>): Record<string, unknown> =>
      minimal({ actions: [{ id: 'save', route: 'save', fields: [{ key: 'at', ...field }] }] })
    const fieldOf = (field: Record<string, unknown>) =>
      parseAppSpec(withField(field)).actions[0]?.fields?.[0]

    expect(
      fieldOf({ type: 'datetime', min: '2026-01-01 08:00', max: '2026-12-31 20:00' }),
    ).toMatchObject({ min: '2026-01-01 08:00', max: '2026-12-31 20:00' })
    // 'today' 是个日历日，没有时刻：接受它会让上下界变成「今天零点」，
    // 与「今天之内」差出一整天。手机端的 boundOf 也只认完整时刻。
    expect(() => parseAppSpec(withField({ type: 'datetime', min: 'today' }))).toThrow(
      /must be a date-time/,
    )
    expect(() => parseAppSpec(withField({ type: 'datetime', max: '2026-12-31' }))).toThrow(
      /must be a date-time/,
    )
    expect(() =>
      parseAppSpec(withField({ type: 'datetime', min: '2026-12-31 20:00', max: '2026-01-01 08:00' })),
    ).toThrow(/must not be earlier/)
  })

  it('datetime 的 default 只收完整时刻，且不能落在区间外', () => {
    const withField = (field: Record<string, unknown>): Record<string, unknown> =>
      minimal({ actions: [{ id: 'save', route: 'save', fields: [{ key: 'at', ...field }] }] })

    expect(
      parseAppSpec(withField({ type: 'datetime', default: '2026-01-31 14:30' })).actions[0]?.fields?.[0],
    ).toMatchObject({ default: '2026-01-31 14:30' })
    expect(() => parseAppSpec(withField({ type: 'datetime', default: '2026-01-31' }))).toThrow(
      /must be a date-time/,
    )
    expect(() =>
      parseAppSpec(withField({ type: 'datetime', min: '2026-02-01 00:00', default: '2026-01-31 14:30' })),
    ).toThrow(/earlier than min/)
  })
})

describe('readAppSpec', () => {
  it('returns null for a plugin without app.json', async () => {
    const dir = await tempDir()
    expect(await readAppSpec(dir, 'demo')).toBeNull()
  })

  it('returns null for an oversized app.json instead of parsing it', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'app.json'), `{"id":"demo","title":"${'x'.repeat(MAX_APP_SPEC_BYTES)}"}`)
    expect(await readAppSpec(dir, 'demo')).toBeNull()
  })

  it('throws on invalid JSON because that is a broken install, not an empty plugin', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'app.json'), '{ not json')
    await expect(readAppSpec(dir, 'demo')).rejects.toThrow(/not valid JSON/)
  })
})

describe('listAppDirs', () => {
  // 应用跟人走：目录是 `~/.pilot/apps`，与工作区无关。测试把「人」重定向到临时
  // 目录，否则会去读跑测试这台机器上真实的 16 个应用。
  const originalHome = process.env['PILOT_HOME']
  let home = ''

  afterEach(() => {
    if (originalHome === undefined) delete process.env['PILOT_HOME']
    else process.env['PILOT_HOME'] = originalHome
  })

  async function tempHome(): Promise<string> {
    const base = await mkdtemp(join(tmpdir(), 'pilot-home-'))
    cleanups.push(base)
    home = join(base, '.pilot')
    process.env['PILOT_HOME'] = home
    await mkdir(home, { recursive: true })
    return home
  }

  it('lists app directories under ~/.pilot/apps and skips the runtime state folder', async () => {
    const apps = join(await tempHome(), 'apps')
    await mkdir(join(apps, 'ledger'), { recursive: true })
    await mkdir(join(apps, 'clinic'), { recursive: true })
    await mkdir(join(apps, '.state'), { recursive: true })
    await writeFile(join(apps, 'grants.json'), '{}')

    // 传的 root 是工作区：应用已经不看它了。
    const dirs = await listAppDirs(await tempDir())
    expect(dirs.map((dir) => dir.split(/[\\/]/).pop())).toEqual(['clinic', 'ledger'])
  })

  it('ignores a plugin directory, because a plugin is not an app even when it ships app.json', async () => {
    const home = await tempHome()
    await mkdir(join(home, 'plugins', 'snippet'), { recursive: true })
    await writeFile(join(home, 'plugins', 'snippet', 'app.json'), '{"id":"snippet"}')

    expect(await listAppDirs(await tempDir())).toEqual([])
  })

  it('returns an empty list when there is no apps folder yet', async () => {
    await tempHome()
    expect(await listAppDirs(await tempDir())).toEqual([])
  })
})

describe('icon（应用 logo）', () => {
  it('keeps a short text icon as-is and trims it', () => {
    const spec = parseAppSpec(minimal({ icon: ' 🩺 ' }))
    expect(spec.icon).toBe('🩺')
    expect(spec.iconData).toBe('')
  })

  it('accepts an image file name and leaves reading it to readAppSpec', () => {
    const spec = parseAppSpec(minimal({ icon: 'logo.PNG' }))
    expect(spec.icon).toBe('logo.PNG')
    // 解析阶段不碰磁盘：目录里没有这张图时也不该报错，只是没有图片数据。
    expect(spec.iconData).toBe('')
  })

  it('rejects a path that could escape the app directory', () => {
    expect(() => parseAppSpec(minimal({ icon: '../../secret.png' }))).toThrow(AppSpecError)
    expect(() => parseAppSpec(minimal({ icon: 'sub/logo.png' }))).toThrow(/bare file name/)
  })

  it('rejects text longer than the glyph budget instead of silently cutting it', () => {
    expect(() => parseAppSpec(minimal({ icon: 'x'.repeat(MAX_APP_ICON_TEXT + 1) }))).toThrow(/at most/)
  })

  it('counts emoji as characters, not UTF-16 units, so a 2-character emoji fits', () => {
    const spec = parseAppSpec(minimal({ icon: '🩺💊' }))
    expect(spec.icon).toBe('🩺💊')
  })

  it('treats a missing or empty icon as unset', () => {
    expect(parseAppSpec(minimal()).icon).toBe('')
    expect(parseAppSpec(minimal({ icon: '   ' })).icon).toBe('')
  })

  it('reads an image file into a data URL', async () => {
    const dir = await tempDir()
    // 1x1 透明 PNG：只要能读出来并带上正确 mime 就够，不校验像素。
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    )
    await writeFile(
      join(dir, 'app.json'),
      JSON.stringify(minimal({ icon: 'icon.png' })),
    )
    await writeFile(join(dir, 'icon.png'), png)

    const spec = await readAppSpec(dir, 'demo')
    expect(spec?.iconData).toBe(`data:image/png;base64,${png.toString('base64')}`)
  })

  it('drops the image silently when it is missing, oversized or not an image name', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'app.json'), JSON.stringify(minimal({ icon: 'nope.png' })))
    // 图标丢了不该让整个应用从列表里消失：只是退回文字方块。
    const spec = await readAppSpec(dir, 'demo')
    expect(spec?.icon).toBe('nope.png')
    expect(spec?.iconData).toBe('')

    const big = await tempDir()
    await writeFile(
      join(big, 'app.json'),
      JSON.stringify(minimal({ icon: 'big.png' })),
    )
    await writeFile(join(big, 'big.png'), Buffer.alloc(MAX_APP_ICON_BYTES + 1))
    expect((await readAppSpec(big, 'demo'))?.iconData).toBe('')

    // 扩展名是图片名但内容随便：照样给出 data URL，由界面按图片失败处理。
    const svg = await tempDir()
    await writeFile(join(svg, 'app.json'), JSON.stringify(minimal({ icon: 'a.svg' })))
    await writeFile(join(svg, 'a.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    expect((await readAppSpec(svg, 'demo'))?.iconData).toMatch(/^data:image\/svg\+xml;base64,/)
  })
})

describe('writeAppIcon（文本级改写 icon 一行）', () => {
  /** 模拟真实 app.json：多键、带缩进、有单行子对象——改 logo 不该把这种排版揉掉。 */
  const pretty = [
    '{',
    '  "id": "demo",',
    '  "title": "示例",',
    '  "version": 1,',
    '  "home": { "route": "home" },',
    '  "actions": []',
    '}',
    '',
  ].join('\n')

  it('inserts icon after title and leaves every other line byte-identical', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'app.json'), pretty)

    await writeAppIcon(dir, '🩺')

    const text = await readFile(join(dir, 'app.json'), 'utf8')
    // 换成整份 JSON.stringify 重排会丢掉单行 home：这里逐行钉住原有排版。
    expect(text).toBe(
      [
        '{',
        '  "id": "demo",',
        '  "title": "示例",',
        '  "icon": "🩺",',
        '  "version": 1,',
        '  "home": { "route": "home" },',
        '  "actions": []',
        '}',
        '',
      ].join('\n'),
    )
    expect((await readAppSpec(dir, 'demo'))?.icon).toBe('🩺')
  })

  it('replaces an existing icon in place without touching the rest', async () => {
    const dir = await tempDir()
    await writeFile(
      join(dir, 'app.json'),
      pretty.replace('  "title": "示例",\n', '  "title": "示例",\n  "icon": "📒",\n'),
    )

    await writeAppIcon(dir, 'icon.png')

    const text = await readFile(join(dir, 'app.json'), 'utf8')
    expect(text.match(/"icon"/g)?.length).toBe(1)
    expect(text).toContain('  "icon": "icon.png",\n')
    expect(text.endsWith('}\n')).toBe(true)
    expect(JSON.parse(text).version).toBe(1)
  })

  it('replaces an icon written on the last key, where there is no trailing comma', async () => {
    const dir = await tempDir()
    await writeFile(
      join(dir, 'app.json'),
      '{\n  "id": "demo",\n  "title": "示例",\n  "home": { "route": "home" },\n  "icon": "📒"\n}\n',
    )

    await writeAppIcon(dir, '💊')

    const text = await readFile(join(dir, 'app.json'), 'utf8')
    expect(text).toContain('  "icon": "💊"\n}\n')
    expect(JSON.parse(text).icon).toBe('💊')
  })

  it('removes the key and the dangling comma when the icon is the last key', async () => {
    const dir = await tempDir()
    await writeFile(
      join(dir, 'app.json'),
      '{\n  "id": "demo",\n  "title": "示例",\n  "home": { "route": "home" },\n  "icon": "📒"\n}\n',
    )

    await writeAppIcon(dir, '')

    const text = await readFile(join(dir, 'app.json'), 'utf8')
    // 只删行不收逗号会写出 `},\n}` 这种非法 JSON，重启后整个应用从列表消失。
    expect(JSON.parse(text).icon).toBeUndefined()
    expect(text).not.toContain('"icon"')
    expect(text).toContain('"home": { "route": "home" }\n}')
  })

  it('keeps a following key valid when the removed icon is in the middle', async () => {
    const dir = await tempDir()
    await writeFile(
      join(dir, 'app.json'),
      '{\n  "id": "demo",\n  "title": "示例",\n  "icon": "📒",\n  "home": { "route": "home" }\n}\n',
    )

    await writeAppIcon(dir, '')

    const parsed = JSON.parse(await readFile(join(dir, 'app.json'), 'utf8'))
    expect(parsed).toEqual({ id: 'demo', title: '示例', home: { route: 'home' } })
  })

  it('refuses a path-like icon and leaves the file untouched', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'app.json'), pretty)

    await expect(writeAppIcon(dir, '../escape.png')).rejects.toThrow(AppSpecError)
    expect(await readFile(join(dir, 'app.json'), 'utf8')).toBe(pretty)
  })

  it('refuses a directory without app.json', async () => {
    const dir = await tempDir()
    await expect(writeAppIcon(dir, '🩺')).rejects.toThrow(/app\.json/)
  })

  it('copies a picked image to icon.<ext> and writes the file name into app.json', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'app.json'), pretty)
    const source = join(await tempDir(), 'logo.PNG')
    // 1x1 PNG，内容不重要，只看复制与命名。
    await writeFile(
      source,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
        'base64',
      ),
    )

    await expect(importAppIconImage(dir, source)).resolves.toBe('icon.png')
    const spec = await readAppSpec(dir, 'demo')
    expect(spec?.icon).toBe('icon.png')
    expect(spec?.iconData).toMatch(/^data:image\/png;base64,/)
  })

  it('drops the previous image when the extension changes', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'app.json'), pretty)
    await writeFile(join(dir, 'icon.jpg'), Buffer.alloc(8))
    const source = join(await tempDir(), 'next.webp')
    await writeFile(source, Buffer.alloc(16))

    await importAppIconImage(dir, source)

    await expect(readFile(join(dir, 'icon.jpg'))).rejects.toThrow()
    expect((await readFile(join(dir, 'icon.webp'))).length).toBe(16)
  })
})

describe('url（绑定链接 / 纯 H5 应用）', () => {
  it('没有 url 时为空串；写了 url 就自动归为 web，且不再要求 home', () => {
    expect(parseAppSpec(minimal()).url).toBe('')
    // 纯 H5 应用的最小声明：只有 id / title / url，没有 home 也要能装。
    const spec = parseAppSpec({ id: 'gate', title: '网关', url: 'https://gw.example.com/' })
    expect(spec.url).toBe('https://gw.example.com/')
    expect(spec.type).toBe('web')
    // 按 type 分流的代码仍会读 home，留一份空壳而不是 undefined。
    expect(spec.home.route).toBe('home')
  })

  it('去掉首尾空白，空串等于没绑定', () => {
    expect(parseAppSpec(minimal({ url: '  https://a.example.com/x  ' })).url).toBe('https://a.example.com/x')
    expect(parseAppSpec(minimal({ url: '   ' })).url).toBe('')
  })

  it('拒掉非 http(s) 与非绝对地址：内置浏览器会执行它们或读本机文件', () => {
    for (const bad of [
      'javascript:alert(1)',
      'file:///C:/Windows/win.ini',
      'data:text/html,<h1>x</h1>',
      '/relative/path',
      'gw.example.com/app',
    ]) {
      expect(() => parseAppSpec(minimal({ url: bad }))).toThrow(AppSpecError)
    }
    expect(() => parseAppSpec(minimal({ url: 42 }))).toThrow(/must be a string/)
    const long = 'https://a.example.com/' + 'x'.repeat(MAX_APP_URL_CHARS)
    expect(() => parseAppSpec(minimal({ url: long }))).toThrow(/longer than/)
  })
})

describe('writeAppUrl（文本级改写 url 一行）', () => {
  const pretty = [
    '{',
    '  "id": "demo",',
    '  "title": "示例",',
    '  "version": 1,',
    '  "home": { "route": "home" },',
    '  "actions": []',
    '}',
    '',
  ].join('\n')

  it('没有 url 时插在 title 后面，其余行逐字不变', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'app.json'), pretty)

    await writeAppUrl(dir, 'https://gw.example.com/app')

    const text = await readFile(join(dir, 'app.json'), 'utf8')
    expect(text).toBe(pretty.replace('  "title": "示例",\n', '  "title": "示例",\n  "url": "https://gw.example.com/app",\n'))
    // 回读必须看到同一个地址，并且 type 随之变成 web。
    const spec = await readAppSpec(dir, 'demo')
    expect(spec?.url).toBe('https://gw.example.com/app')
    expect(spec?.type).toBe('web')
  })

  it('已有 url 时原地替换，不会写出两行', async () => {
    const dir = await tempDir()
    await writeFile(
      join(dir, 'app.json'),
      pretty.replace('  "title": "示例",\n', '  "title": "示例",\n  "url": "https://old.example.com/",\n'),
    )

    await writeAppUrl(dir, 'https://new.example.com/')

    const text = await readFile(join(dir, 'app.json'), 'utf8')
    expect(text.match(/"url"/g)?.length).toBe(1)
    expect(JSON.parse(text).url).toBe('https://new.example.com/')
  })

  it('传空串解除绑定：删行并收掉悬空逗号，应用回到原形态', async () => {
    const dir = await tempDir()
    await writeFile(
      join(dir, 'app.json'),
      '{\n  "id": "demo",\n  "title": "示例",\n  "url": "https://gw.example.com/",\n  "home": { "route": "home" }\n}\n',
    )

    await writeAppUrl(dir, '')

    const text = await readFile(join(dir, 'app.json'), 'utf8')
    expect(text).not.toContain('"url"')
    const parsed = JSON.parse(text)
    expect(parsed).toEqual({ id: 'demo', title: '示例', home: { route: 'home' } })
    expect((await readAppSpec(dir, 'demo'))?.type).toBe('mini')
  })

  it('非法地址与坏 app.json 都拒绝，文件保持原样', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'app.json'), pretty)
    await expect(writeAppUrl(dir, 'javascript:alert(1)')).rejects.toThrow(AppSpecError)
    expect(await readFile(join(dir, 'app.json'), 'utf8')).toBe(pretty)

    const broken = await tempDir()
    await writeFile(join(broken, 'app.json'), '{ "id": ')
    await expect(writeAppUrl(broken, 'https://gw.example.com/')).rejects.toThrow(/不是合法 JSON/)
    expect(await readFile(join(broken, 'app.json'), 'utf8')).toBe('{ "id": ')
  })

  it('没有 app.json 的目录不能绑定链接', async () => {
    await expect(writeAppUrl(await tempDir(), 'https://gw.example.com/')).rejects.toThrow(/app\.json/)
  })
})

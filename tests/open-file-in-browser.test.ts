import { describe, expect, it, vi } from 'vitest'
import { explainOpenError, openFileInBrowser } from '../src/main/browser-open'

/**
 * 「浏览器打开 HTML」在 Windows 上的真实失败形态（本机 electron 探针实测）：
 *
 *   shell.openPath(不存在的文件)          → 返回字符串 "Failed to open path"
 *   shell.openExternal(不存在的 file URL) → reject "Failed to open: 系统找不到指定的文件。 (0x2)"
 *
 * 也就是说用户看到的 0x2 那句一定来自 openExternal。文件其实在磁盘上时它同样会
 * 返回 0x2（网络盘、OneDrive 占位文件、被改过的关联），所以这条路必须有兜底，
 * 否则用户只会看到一句英文系统错误，以为按钮坏了。
 */

function deps(overrides: Partial<Parameters<typeof openFileInBrowser>[0]> = {}) {
  return {
    openExternal: vi.fn(async () => {}),
    openPath: vi.fn(async () => ''),
    exists: vi.fn(async () => true),
    ...overrides,
  }
}

const target = 'E:\\ws\\report.html'

/** 把 vi.fn 的调用记录取出来，免得在深类型里写 `.mock` 断言。 */
function callsOf(fn: unknown): unknown[][] {
  return (fn as { mock: { calls: unknown[][] } }).mock.calls
}

/** 取第 n 次调用的第一个实参。 */
function firstArgOf(fn: unknown, n = 0): unknown {
  return (callsOf(fn)[n] ?? [])[0]
}

describe('openFileInBrowser', () => {
  it('正常时交给默认浏览器，不去碰关联程序', async () => {
    const d = deps()
    const outcome = await openFileInBrowser(d, target)

    expect(outcome).toEqual({ ok: true, via: 'browser' })
    expect(d.openExternal).toHaveBeenCalledTimes(1)
    expect(firstArgOf(d.openExternal)).toBe('file:///E:/ws/report.html')
    expect(d.openPath).not.toHaveBeenCalled()
  })

  it('openExternal 报 0x2 但文件还在（英文路径）：退回系统关联程序，不把错误抛给用户', async () => {
    const d = deps({
      openExternal: vi.fn(async () => {
        throw new Error('Failed to open: 系统找不到指定的文件。 (0x2)')
      }),
    })
    const outcome = await openFileInBrowser(d, target)

    expect(outcome).toMatchObject({ ok: true, via: 'associated-app' })
    if (!outcome.ok || outcome.via !== 'associated-app') throw new Error('should have fallen back')
    expect(outcome.browserError).toContain('0x2')
    expect(d.exists).toHaveBeenCalledWith(target)
    expect(d.openPath).toHaveBeenCalledWith(target)
  })

  it('文件在打开前已经没了：直接说文件不在，不去撞第二次', async () => {
    const d = deps({
      openExternal: vi.fn(async () => {
        throw new Error('Failed to open: 系统找不到指定的文件。 (0x2)')
      }),
      exists: vi.fn(async () => false),
    })
    const outcome = await openFileInBrowser(d, target)

    expect(outcome).toMatchObject({ ok: false, vanished: true })
    expect(d.openPath).not.toHaveBeenCalled()
  })

  it('两条路都失败时把两条原因都留下，便于下次定位', async () => {
    const d = deps({
      openExternal: vi.fn(async () => {
        throw new Error('Failed to open: 系统找不到指定的文件。 (0x2)')
      }),
      openPath: vi.fn(async () => 'Failed to open path'),
    })
    const outcome = await openFileInBrowser(d, target)

    expect(outcome).toMatchObject({ ok: false, vanished: false })
    if (outcome.ok) throw new Error('should have failed')
    expect(outcome.reason).toContain('0x2')
  })

  it('中文文件名：直接交给关联程序，不去撞 openExternal 那次必失败', async () => {
    const d = deps()
    const outcome = await openFileInBrowser(d, 'E:\\ws\\报告.html')

    expect(outcome).toEqual({ ok: true, via: 'associated-app' })
    expect(d.openPath).toHaveBeenCalledWith('E:\\ws\\报告.html')
    expect(d.openExternal).not.toHaveBeenCalled()
  })

  it('中文目录也算非 ASCII：同样走关联程序', async () => {
    const d = deps()
    const outcome = await openFileInBrowser(d, 'E:\\ws\\江南锦族\\report.html')

    expect(outcome).toMatchObject({ ok: true, via: 'associated-app' })
    expect(d.openExternal).not.toHaveBeenCalled()
  })

  it('中文路径下关联程序也失败时，再给浏览器一次机会并留下两条原因', async () => {
    const d = deps({
      openPath: vi.fn(async () => 'Failed to open path'),
      openExternal: vi.fn(async () => {
        throw new Error('Failed to open: 系统找不到指定的文件。 (0x2)')
      }),
    })
    const outcome = await openFileInBrowser(d, 'E:\\ws\\报告.html')

    expect(outcome).toMatchObject({ ok: false, vanished: false })
    if (outcome.ok) throw new Error('should have failed')
    expect(outcome.reason).toContain('Failed to open path')
  })

  it('英文路径先走浏览器：openExternal 成功后不再调关联程序', async () => {
    const d = deps()
    const outcome = await openFileInBrowser(d, 'E:\\ws\\report.html')
    expect(outcome).toEqual({ ok: true, via: 'browser' })
    expect(d.openPath).not.toHaveBeenCalled()
  })

  it('路径里的特殊字符由 file URL 承担编码，不手拼字符串', async () => {
    const d = deps()
    await openFileInBrowser(d, 'E:\\ws\\a b #1.html')
    expect(firstArgOf(d.openExternal)).toBe('file:///E:/ws/a%20b%20%231.html')
  })
})

describe('explainOpenError', () => {
  it('把 0x2 那句英文系统错误翻成用户认得的说法', () => {
    expect(explainOpenError('Failed to open: 系统找不到指定的文件。 (0x2)')).toBe(
      '系统找不到这个文件',
    )
    expect(explainOpenError('Failed to open: The system cannot find the file specified. (0x2)')).toBe(
      '系统找不到这个文件',
    )
  })

  it('没有关联程序时说清楚是没有程序，而不是文件没了', () => {
    expect(explainOpenError('Failed to open: No association (0x1f)')).toBe(
      '这台机器没有打开 .html 的程序',
    )
  })

  it('不认识的错误原样带出去，至少能拿去搜', () => {
    expect(explainOpenError('Failed to open: 拒绝访问。 (0x5)')).toBe(
      'Failed to open: 拒绝访问。 (0x5)',
    )
  })
})

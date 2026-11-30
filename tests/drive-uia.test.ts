import { describe, expect, it } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runDrive, validateSteps } from '../src/main/agent/drive'
import { buildUiaScript } from '../src/main/agent/drive/uia-script'
import { windowHandleFromSourceId } from '../src/main/agent/window-bounds'

const signal = new AbortController().signal

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-drive-uia-'))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'uia-target' }), 'utf8')
  return dir
}

describe('buildUiaScript', () => {
  it('embeds the payload and ships the focus fallback in one process', () => {
    const script = buildUiaScript({
      windowTitle: 'WeChat',
      actions: [
        { action: 'focus' },
        { action: 'click', xPercent: 50, yPercent: 90 },
        { action: 'paste', value: 'hello' },
        { action: 'keys', keys: ['enter'] },
      ],
    })
    expect(script).toContain('AttachThreadInput')
    expect(script).toContain('keybd_event')
    expect(script).toContain('mouse_event')
    // try/finally 必须在：AttachThreadInput 不 detach 会把两个线程的输入队列一直粘在一起。
    expect(script).toMatch(/finally \{\s*\n?\s*if \(\$attached\)/)
    expect(script).toContain("if ($name -eq 'paste')")
    expect(script).toContain("if ($name -eq 'keys')")

    const encoded = /FromBase64String\('([^']+)'\)/.exec(script)?.[1] ?? ''
    const payload = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as {
      windowTitle: string
      actions: { action: string }[]
    }
    expect(payload.windowTitle).toBe('WeChat')
    expect(payload.actions.map((entry) => entry.action)).toEqual(['focus', 'click', 'paste', 'keys'])
    // base64 是把文本安全送进 -Command 的唯一办法：引号和换行都不能直传。
    expect(script).not.toContain('hello')
  })
})

describe('validateSteps for uia', () => {
  it('keeps every new win32 input field', () => {
    const steps = validateSteps([
      {
        do: 'uia',
        uiaAction: 'sequence',
        windowTitle: 'WeChat',
        waitMs: 250,
        actions: [
          { action: 'focus' },
          { action: 'click', xPercent: 50, yPercent: 90, waitMs: 80 },
          { action: 'paste', value: '早安', relativeTo: 'window' },
          { action: 'keys', keys: ['enter'] },
        ],
      },
      { do: 'uia', uiaAction: 'click', x: 40, y: 60, relativeTo: 'screen' },
      { do: 'uia', uiaAction: 'keys', keys: ['ctrl', 'v'] },
    ])

    expect(steps[0]?.uiaAction).toBe('sequence')
    expect(steps[0]?.waitMs).toBe(250)
    expect(steps[0]?.actions).toHaveLength(4)
    expect(steps[0]?.actions?.[1]).toMatchObject({ action: 'click', xPercent: 50, yPercent: 90, waitMs: 80 })
    expect(steps[0]?.actions?.[2]).toMatchObject({ action: 'paste', value: '早安', relativeTo: 'window' })
    expect(steps[1]?.relativeTo).toBe('screen')
    expect(steps[2]?.keys).toEqual(['ctrl', 'v'])
  })

  it('rejects unknown actions and malformed specs instead of silently dropping them', () => {
    expect(() => validateSteps([{ do: 'uia', uiaAction: 'doubleclick' }])).toThrow(/uiaAction must be one of/)
    expect(() => validateSteps([{ do: 'uia', uiaAction: 'sequence', actions: [] }])).toThrow(/actions must be a non-empty/)
    expect(() =>
      validateSteps([{ do: 'uia', uiaAction: 'sequence', actions: [{ action: 'teleport' }] }]),
    ).toThrow(/actions\[0\]\.action must be one of/)
    expect(() => validateSteps([{ do: 'uia', uiaAction: 'click', relativeTo: 'page' }])).toThrow(/relativeTo must be window or screen/)
    expect(() =>
      validateSteps([{ do: 'uia', uiaAction: 'keys', keys: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }]),
    ).toThrow(/keys must be an array of at most 8/)
  })

  it('refuses a focus-less action without a window title only at execution time', async () => {
    const root = await workspace()
    const result = await runDrive({
      root,
      hints: {},
      surfaceOrder: ['uia'],
      steps: [{ do: 'uia', uiaAction: 'keys', keys: ['enter'] }],
      allowFallback: false,
      signal,
    })
    expect(result.ok).toBe(false)
    expect(result.steps[0]?.surface).toBe('uia')
    expect(result.steps[0]?.error ?? '').toMatch(/windowTitle/)
  })

  it('reports a missing key combination before starting PowerShell', async () => {
    const root = await workspace()
    const result = await runDrive({
      root,
      hints: { windowTitle: 'Some Window' },
      surfaceOrder: ['uia'],
      steps: [{ do: 'uia', uiaAction: 'keys', windowTitle: 'Some Window' }],
      allowFallback: false,
      signal,
    })
    expect(result.ok).toBe(false)
    expect(result.steps[0]?.error ?? '').toMatch(/uia keys needs keys/)
  })
})

describe('windowHandleFromSourceId', () => {
  it('reads the HWND out of a desktopCapturer id', () => {
    expect(windowHandleFromSourceId('window:131202:0')).toBe(131202)
    expect(windowHandleFromSourceId('  window:42:1 ')).toBe(42)
    expect(windowHandleFromSourceId('screen:0:0')).toBeNull()
    expect(windowHandleFromSourceId('window:0:0')).toBeNull()
  })
})

describe('screenshot on a non-screenshot surface', () => {
  it('runs a mid-flow screenshot even when the surface order is cli', async () => {
    const root = await workspace()
    const result = await runDrive({
      root,
      hints: {},
      surfaceOrder: ['cli'],
      steps: [
        { do: 'cli', command: 'node', args: ['-e', "console.log('before-shot')"], expectOutput: 'before-shot' },
        { do: 'screenshot', windowTitle: 'Fake App', label: 'after-cli' },
      ],
      allowFallback: false,
      signal,
      captureScreenshot: async () => ({
        ok: true,
        output: 'Captured Fake App (800x600)',
        metadata: { images: ['data:image/jpeg;base64,ZmFrZQ=='] },
      }),
    })
    expect(result.ok).toBe(true)
    expect(result.steps[1]?.surface).toBe('screenshot')
    expect(result.images).toEqual(['data:image/jpeg;base64,ZmFrZQ=='])
  })
})

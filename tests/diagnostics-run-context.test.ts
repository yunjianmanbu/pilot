import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: () => '',
    getVersion: () => '0.0.0',
    isPackaged: false,
    on: () => undefined,
  },
  dialog: {},
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
}))

import { crashEntry } from '../src/main/app-audit'
import { appState } from '../src/main/app-state'
import { broadcast, log } from '../src/main/diagnostics'

describe('崩溃日志的运行关联', () => {
  afterEach(() => {
    appState.earlyLogs.length = 0
  })

  it('崩溃条目带上最近一轮运行与活跃状态', () => {
    appState.earlyLogs.length = 0
    broadcast({ type: 'run.started', sessionId: 's1', runId: 'r1', profileVersion: null, mode: 'auto' })
    log(crashEntry({ event: 'renderer-error', source: 'renderer', detail: { summary: 'boom' } }))
    expect(appState.earlyLogs.at(-1)?.detail).toMatchObject({
      source: 'renderer',
      runId: 'r1',
      sessionId: 's1',
      runActive: true,
    })
  })
})

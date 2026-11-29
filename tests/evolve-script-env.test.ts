import { describe, expect, it } from 'vitest'
import { evolveScriptEnv } from '../src/core/evolve'

/**
 * 自升级脚本跑的是纯 Node，解不开桌面端的 DPAPI 密文。
 * 少了这一步，手机上只会看到「判定失败」，看不出真正原因是 Key 没带过去。
 */
describe('evolve 脚本子进程的环境', () => {
  it('把本实例解出来的 Key 放进 PILOT_API_KEY', () => {
    const env = evolveScriptEnv({ PATH: '/usr/bin' }, 'sk-test-123')
    expect(env['PILOT_API_KEY']).toBe('sk-test-123')
    expect(env['PATH']).toBe('/usr/bin')
  })

  it('没有 Key 时不写这个变量，而不是写空串', () => {
    for (const value of [null, undefined, '', '   ']) {
      const env = evolveScriptEnv({ PATH: '/usr/bin' }, value)
      expect('PILOT_API_KEY' in env).toBe(false)
    }
  })

  it('不修改传进来的环境对象', () => {
    const base: NodeJS.ProcessEnv = { PATH: '/usr/bin' }
    evolveScriptEnv(base, 'sk-test-123')
    expect('PILOT_API_KEY' in base).toBe(false)
  })
})

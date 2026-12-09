import { describe, expect, it } from 'vitest'
import {
  OFFICIAL_RELAY_URL,
  isOfficialRelay,
  maskRelayUrl,
  normalizeRelayUrl,
  parseRelayCapacity,
  parseRelayEndpoint,
  relayCapacityUrl,
  splitRelayUrl,
} from '../src/shared/relay'

const CODE = 'home:0123456789abcdef0123456789abcdef'

describe('normalizeRelayUrl', () => {
  it('treats empty values as LAN-only mode', () => {
    expect(normalizeRelayUrl(undefined)).toBe('')
    expect(normalizeRelayUrl(null)).toBe('')
    expect(normalizeRelayUrl('')).toBe('')
    expect(normalizeRelayUrl('   ')).toBe('')
  })

  it('accepts ws and wss endpoints', () => {
    expect(normalizeRelayUrl('wss://relay.example.com/connector')).toBe(
      'wss://relay.example.com/connector',
    )
    expect(normalizeRelayUrl(' ws://192.168.1.10:8789/connector ')).toBe(
      'ws://192.168.1.10:8789/connector',
    )
  })

  it('keeps the #k= admission code and the query', () => {
    expect(normalizeRelayUrl(`wss://relay.example.com/c/9f3a#k=${CODE}`)).toBe(
      `wss://relay.example.com/c/9f3a#k=${CODE}`,
    )
    expect(normalizeRelayUrl('wss://relay.example.com/connector?token=1')).toBe(
      'wss://relay.example.com/connector?token=1',
    )
    expect(normalizeRelayUrl('wss://relay.example.com/connector?token=1#k=' + CODE)).toBe(
      `wss://relay.example.com/connector?token=1#k=${CODE}`,
    )
  })

  it('rejects any other fragment', () => {
    // Only the exact `k=` form is a credential. Anything else stays what it
    // always was: not a relay address.
    expect(normalizeRelayUrl('wss://relay.example.com/connector#frag')).toBeNull()
    expect(normalizeRelayUrl('wss://relay.example.com/connector#k=')).toBeNull()
    expect(normalizeRelayUrl('wss://relay.example.com/connector#k=too-short')).toBeNull()
    expect(normalizeRelayUrl(`wss://relay.example.com/connector#p=${CODE}`)).toBeNull()
  })

  it('rejects other schemes and non-URL values', () => {
    expect(normalizeRelayUrl('https://relay.example.com/connector')).toBeNull()
    expect(normalizeRelayUrl('relay.example.com')).toBeNull()
    expect(normalizeRelayUrl('not a url')).toBeNull()
    expect(normalizeRelayUrl(42)).toBeNull()
  })

  it('rejects credentials embedded in the URL', () => {
    expect(normalizeRelayUrl('wss://user:pass@relay.example.com/connector')).toBeNull()
    expect(normalizeRelayUrl('wss://user@relay.example.com/connector')).toBeNull()
  })

  it('rejects overlong values', () => {
    expect(normalizeRelayUrl(`wss://relay.example.com/${'a'.repeat(600)}`)).toBeNull()
  })
})

describe('splitRelayUrl / maskRelayUrl', () => {
  it('separates the endpoint from the admission code', () => {
    expect(splitRelayUrl(`wss://relay.example.com/c/9f3a#k=${CODE}`)).toEqual({
      url: 'wss://relay.example.com/c/9f3a',
      access: CODE,
    })
    expect(splitRelayUrl('wss://relay.example.com/c/9f3a')).toEqual({
      url: 'wss://relay.example.com/c/9f3a',
      access: '',
    })
    expect(splitRelayUrl('')).toEqual({ url: '', access: '' })
    expect(splitRelayUrl(null)).toEqual({ url: '', access: '' })
  })

  it('masks the code for anything the user can screenshot', () => {
    expect(maskRelayUrl(`wss://relay.example.com/c/9f3a#k=${CODE}`)).toBe(
      'wss://relay.example.com/c/9f3a',
    )
  })
})

describe('parseRelayEndpoint', () => {
  it('round-trips a canonical endpoint', () => {
    const endpoint = parseRelayEndpoint(`wss://relay.example.com/c/9f3a#k=${CODE}`)
    expect(endpoint).not.toBeNull()
    expect(normalizeRelayUrl(`${endpoint!.url}#k=${endpoint!.access}`)).toBe(
      `wss://relay.example.com/c/9f3a#k=${CODE}`,
    )
  })

  it('drops the default port spelling the same way twice', () => {
    expect(normalizeRelayUrl('wss://relay.example.com:443/c/9f3a')).toBe(
      'wss://relay.example.com/c/9f3a',
    )
  })
})

describe('official relay', () => {
  it('is a normal wss endpoint, so it can be replaced at any time', () => {
    // 官方中继只是内置的默认值：存进设置的仍是普通字符串，能换回自建或局域网。
    expect(normalizeRelayUrl(OFFICIAL_RELAY_URL)).toBe(OFFICIAL_RELAY_URL)
    expect(isOfficialRelay(OFFICIAL_RELAY_URL)).toBe(true)
    // 带准入码时仍然认作官方（比较的是去码后的地址）。
    expect(isOfficialRelay(`${OFFICIAL_RELAY_URL}#k=${CODE}`)).toBe(true)
    expect(isOfficialRelay('wss://relay.example.com/connector')).toBe(false)
    expect(isOfficialRelay('')).toBe(false)
    expect(isOfficialRelay(null)).toBe(false)
  })

  it('asks for capacity at the origin, not on the websocket path', () => {
    expect(relayCapacityUrl(OFFICIAL_RELAY_URL)).toBe('https://pilot.medpilot.cc/capacity')
    expect(relayCapacityUrl(`wss://pilot.medpilot.cc/c/9f3a#k=${CODE}`)).toBe(
      'https://pilot.medpilot.cc/capacity',
    )
    // 本地 `ws://` 走 http，否则自建中继在本机调试时永远查不到容量。
    expect(relayCapacityUrl('ws://192.168.1.10:8789/connector')).toBe(
      'http://192.168.1.10:8789/capacity',
    )
    expect(relayCapacityUrl('')).toBeNull()
    expect(relayCapacityUrl('not a url')).toBeNull()
  })
})

describe('parseRelayCapacity', () => {
  const ok = { ok: true, maxRooms: 10000, rooms: 1812, free: 8188 }

  it('accepts a self-consistent snapshot', () => {
    expect(parseRelayCapacity(ok, 'T0')).toEqual({
      free: 8188,
      total: 10000,
      used: 1812,
      checkedAt: 'T0',
    })
  })

  it('returns null instead of 0 when the snapshot cannot be trusted', () => {
    // 0 会被界面读成「中继已满」，所以所有不确定的情形都必须给 null。
    expect(parseRelayCapacity(null)).toBeNull()
    expect(parseRelayCapacity('<html>404</html>')).toBeNull()
    expect(parseRelayCapacity({ ok: false })).toBeNull()
    expect(parseRelayCapacity({ ok: true, maxRooms: 100, rooms: 10 })).toBeNull()
    expect(parseRelayCapacity({ ok: true, maxRooms: 100, rooms: 10, free: 80 })).toBeNull()
    expect(parseRelayCapacity({ ok: true, maxRooms: 0, rooms: 0, free: 0 })).toBeNull()
    expect(parseRelayCapacity({ ok: true, maxRooms: 100, rooms: -1, free: 101 })).toBeNull()
  })

  it('keeps a genuinely full relay readable as full', () => {
    expect(parseRelayCapacity({ ok: true, maxRooms: 100, rooms: 100, free: 0 }, 'T1')).toEqual({
      free: 0,
      total: 100,
      used: 100,
      checkedAt: 'T1',
    })
  })
})

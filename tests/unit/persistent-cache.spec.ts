import { describe, expect, it } from 'vitest'
import { CACHE_TTL_MS, PersistentCache } from '@/core/query-cache/persistent'
import { memoryStorage } from '@/core/security/storage'

describe('PersistentCache', () => {
  it('removes only recognized legacy entries on upgrade, including old search keys', async () => {
    const local = memoryStorage()
    const cache = new PersistentCache(local)
    const record = { fetchedAt: new Date().toISOString(), data: [{ raw: 'synthetic' }] }
    for (const key of ['accounts:all', 'errors:__all__', 'users:site:example@test:query', 'overview:a,b:today:2026-12-01']) {
      await local.set('query-cache:' + key, record)
    }
    const protectedEntries = {
      'query-cache:v2:accounts:site': { ...record, version: 2 },
      'query-cache:v3:accounts:site': { ...record, version: 3 },
      'query-cache:users:site:': { ...record, version: 4 },
      'query-cache:other:site': record,
      'connections:v1': [],
    }
    for (const [key, value] of Object.entries(protectedEntries)) await local.set(key, value)
    await cache.removeLegacy()
    await cache.removeLegacy()
    expect(await local.getAll()).toEqual(protectedEntries)
  })

  it('returns data within one day and drops older entries', async () => {
    const cache = new PersistentCache(memoryStorage())
    await cache.set('overview', { requests: 9 }, Date.parse('2026-08-26T00:00:00Z'))
    expect(await cache.get('overview', Date.parse('2026-08-26T12:00:00Z'))).toEqual({ requests: 9 })
    expect(await cache.get('overview', Date.parse('2026-08-26T00:00:00Z') + CACHE_TTL_MS + 1)).toBeUndefined()
  })

  it('rejects malformed and future records without overwriting a newer schema', async () => {
    const local = memoryStorage()
    const cache = new PersistentCache(local)
    const key = 'query-cache:v2:accounts'
    await local.set(key, { version: 2, scope: 'accounts', fetchedAt: 'bad', data: ['wrong'] })
    expect(await cache.get('accounts')).toBeUndefined()
    const future = { version: 3, scope: 'accounts', fetchedAt: new Date().toISOString(), data: [] }
    await local.set(key, future)
    await cache.set('accounts', ['replacement'])
    expect(await local.get(key)).toEqual(future)
    expect(await cache.get('accounts')).toBeUndefined()
  })

  it('bounds daily overview storage and never returns the wrong scope', async () => {
    const local = memoryStorage()
    const cache = new PersistentCache(local)
    const key = 'overview:site:rev:today:UTC:2026-12-'
    await cache.set(key + '29', 1)
    await cache.set(key + '30', 2)
    expect(await cache.get(key + '29')).toBeUndefined()
    expect(await cache.get(key + '30')).toBe(2)
    expect(Object.keys(await local.getAll())).toHaveLength(1)
    await cache.invalidate('overview:site:')
    expect(await cache.get(key + '30')).toBeUndefined()
  })

  it('keeps the latest shared overview slot when an earlier date or timezone finishes last', async () => {
    const cache = new PersistentCache(memoryStorage())
    const prefix = 'overview:site:rev:today:'
    const old = prefix + 'UTC:2026-12-29'
    const current = prefix + 'Asia/Singapore:2026-12-30'
    let resolve!: (value: number) => void
    const early = cache.refresh(old, () => new Promise<number>(done => { resolve = done }))
    await cache.refresh(current, async () => 2)
    resolve(1)
    expect(await early).toBe(1)
    expect(await cache.get(old)).toBeUndefined()
    expect(await cache.get(current)).toBe(2)
  })

  it('does not recreate a cache slot invalidated during a refresh', async () => {
    const cache = new PersistentCache(memoryStorage())
    const key = 'accounts:site:rev:'
    let resolve!: (value: number) => void
    const pending = cache.refresh(key, () => new Promise<number>(done => { resolve = done }))
    await cache.invalidate(key)
    resolve(1)
    await pending
    expect(await cache.get(key)).toBeUndefined()
  })
})

import { describe, expect, it } from 'vitest'
import { CACHE_TTL_MS, PersistentCache } from '@/core/query-cache/persistent'
import { memoryStorage } from '@/core/security/storage'

describe('PersistentCache', () => {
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
})

import type { KeyValueStorage } from '@/core/security/storage'

export const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const PREFIX = 'query-cache:v2:'

interface Stored<T> {
  version: 2
  scope: string
  fetchedAt: string
  data: T
}

function storageKey(scope: string) {
  return PREFIX + (scope.startsWith('overview:') ? scope.split(':', 4).join(':') : scope)
}

export class PersistentCache {
  private pending = Promise.resolve()

  constructor(private readonly storage: KeyValueStorage) {}

  async get<T>(key: string, now = Date.now()): Promise<T | undefined> {
    await this.pending
    const stored = (await this.storage.get(storageKey(key)).catch(() => undefined)) as Stored<T> | undefined
    if (stored?.version !== 2 || stored.scope !== key || typeof stored.fetchedAt !== 'string') return undefined
    const age = now - Date.parse(stored.fetchedAt)
    if (!Number.isFinite(age) || age < 0 || age > CACHE_TTL_MS) return undefined
    return stored.data
  }

  private mutate(action: () => Promise<void>) {
    this.pending = this.pending.then(action).catch(() => {})
    return this.pending
  }

  set<T>(key: string, data: T, now = Date.now()): Promise<void> {
    return this.mutate(async () => {
      const slot = storageKey(key)
      const existing = await this.storage.get(slot)
      if (existing && typeof existing === 'object' && 'version' in existing && existing.version !== 2) return
      const stored: Stored<T> = { version: 2, scope: key, fetchedAt: new Date(now).toISOString(), data }
      await this.storage.set(slot, stored)
    })
  }

  invalidate(prefix = ''): Promise<void> {
    return this.mutate(async () => {
      const keys = this.storage.keys ? await this.storage.keys() : Object.keys(await this.storage.getAll())
      for (const key of keys) {
        if (!key.startsWith(PREFIX + prefix)) continue
        const entry = await this.storage.get(key)
        if (entry && typeof entry === 'object' && 'version' in entry && entry.version === 2) {
          await this.storage.remove(key)
        }
      }
    })
  }
}

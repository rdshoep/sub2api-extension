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

function legacyKey(key: string) {
  return /^query-cache:(?:accounts|errors):[\w-]+$/.test(key)
    || /^query-cache:users:[\w-]+:/.test(key)
    || /^query-cache:overview:[\w,-]*:(?:today|24h|7d):\d{4}-\d{2}-\d{2}$/.test(key)
}

export class PersistentCache {
  private pending = Promise.resolve()
  private readonly latest = new Map<string, symbol>()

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

  removeLegacy(): Promise<void> {
    return this.mutate(async () => {
      for (const key of await this.storage.keys?.() ?? []) {
        if (!legacyKey(key)) continue
        const entry = await this.storage.get(key)
        if (entry && typeof entry === 'object' && Object.keys(entry).length === 2
          && 'data' in entry && 'fetchedAt' in entry && typeof entry.fetchedAt === 'string') {
          await this.storage.remove(key)
        }
      }
    })
  }

  async refresh<T>(key: string, load: () => Promise<T>): Promise<T> {
    const slot = storageKey(key)
    const generation = Symbol()
    this.latest.set(slot, generation)
    try {
      const data = await load()
      await this.set(key, data, Date.now(), generation)
      return data
    } finally {
      if (this.latest.get(slot) === generation) this.latest.delete(slot)
    }
  }

  set<T>(key: string, data: T, now = Date.now(), generation?: symbol): Promise<void> {
    return this.mutate(async () => {
      const slot = storageKey(key)
      const existing = await this.storage.get(slot)
      if (generation && this.latest.get(slot) !== generation) return
      if (existing && typeof existing === 'object' && 'version' in existing && existing.version !== 2) return
      const stored: Stored<T> = { version: 2, scope: key, fetchedAt: new Date(now).toISOString(), data }
      await this.storage.set(slot, stored)
    })
  }

  invalidate(prefix = ''): Promise<void> {
    for (const slot of this.latest.keys()) {
      if (slot.startsWith(PREFIX + prefix)) this.latest.delete(slot)
    }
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

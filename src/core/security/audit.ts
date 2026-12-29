import { isSensitiveKey, redactSecrets } from './redact'
import type { AuditEntry } from '@/domain/models'
import type { KeyValueStorage } from './storage'

const KEY = 'audit:entries'
const MAX = 200

function sanitize(value: unknown, secret?: string): unknown {
  if (value == null) return value
  if (typeof value === 'string') return redactSecrets(value, secret)
  if (Array.isArray(value)) return value.map(item => sanitize(item, secret))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = sanitize(v, secret)
      }
    }
    return out
  }
  return value
}

export class AuditLog {
  private pending = Promise.resolve()

  constructor(private readonly storage: KeyValueStorage) {}

  async append(entry: Omit<AuditEntry, 'id' | 'at'> & { id?: string; at?: string }, secret?: string): Promise<AuditEntry> {
    const full: AuditEntry = {
      id: entry.id ?? globalThis.crypto.randomUUID(),
      at: entry.at ?? new Date().toISOString(),
      connectionId: entry.connectionId,
      action: entry.action,
      target: redactSecrets(entry.target, secret),
      reason: redactSecrets(entry.reason, secret),
      before: sanitize(entry.before, secret),
      after: sanitize(entry.after, secret),
      result: entry.result,
      message: entry.message ? redactSecrets(entry.message, secret) : undefined,
    }
    const write = this.pending.then(async () => {
      const existing = await this.list()
      existing.unshift(full)
      await this.storage.set(KEY, existing.slice(0, MAX))
    })
    this.pending = write.catch(() => {})
    await write
    return full
  }

  async list(): Promise<AuditEntry[]> {
    const stored = await this.storage.get(KEY)
    if (!Array.isArray(stored)) return []
    return stored.filter(row => row && typeof row === 'object').map(row => sanitize(row) as AuditEntry)
  }
}

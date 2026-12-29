import { normalizeBaseUrl } from '@/core/http/base-url'
import { CAPABILITY_IDS, type AuthMode, type PlatformConnection } from '@/domain/models'
import type { KeyValueStorage } from '@/core/security/storage'
import { redactSecrets } from '@/core/security/redact'
import { isUsage, previewMerge, validateSnapshot } from '@/domain/portable'

export const CONNECTIONS_KEY = 'connections:v1'
const REVISION = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const CONNECTION_ID = /^[a-zA-Z0-9-]{1,96}$/

export function credentialOwner(ref: unknown): string | undefined {
  if (typeof ref !== 'string') return
  const parts = ref.split(':')
  if (parts[0] !== 'conn' || !CONNECTION_ID.test(parts[1] ?? '')) return
  if (parts.length === 2 || (parts.length === 3 && REVISION.test(parts[2]))) return parts[1]
}

export function credentialRef(id: string, revision: string) {
  if (!REVISION.test(revision)) throw new Error('Invalid credential revision')
  return `conn:${id}:${revision}`
}

export interface AddConnectionInput {
  name: string
  baseUrl: string
  authMode: AuthMode
  readOnly?: boolean
  persistSecrets?: boolean
  lockSecrets?: boolean
  alertsEnabled?: boolean
}

function decode(value: unknown): PlatformConnection | undefined {
  if (!value || typeof value !== 'object') return
  const row = value as PlatformConnection
  const revision = typeof row.revision === 'string' && REVISION.test(row.revision) ? row.revision : undefined
  if (typeof row.id !== 'string' || !CONNECTION_ID.test(row.id)
    || (row.authRef !== 'conn:' + row.id && (!revision || row.authRef !== credentialRef(row.id, revision)))
    || typeof row.name !== 'string' || typeof row.baseUrl !== 'string'
    || (row.authMode !== 'admin-api-key' && row.authMode !== 'jwt')
    || ('schemaVersion' in row && row.schemaVersion !== 1)) return
  let urls
  try {
    urls = normalizeBaseUrl(row.baseUrl)
  } catch {
    return
  }
  if (row.origin !== urls.origin || row.apiBase !== urls.apiBase) return
  const capabilities: PlatformConnection['capabilities'] = {}
  for (const id of CAPABILITY_IDS) {
    const state = row.capabilities?.[id]
    if (state === 'supported' || state === 'unsupported' || state === 'degraded') capabilities[id] = state
  }
  return {
    id: row.id, name: redactSecrets(row.name), baseUrl: urls.siteBase, origin: urls.origin, apiBase: urls.apiBase,
    authRef: row.authRef, authMode: row.authMode, readOnly: row.readOnly !== false,
    persistSecrets: row.persistSecrets === true, lockSecrets: row.lockSecrets === true, alertsEnabled: row.alertsEnabled === true,
    status: ['online', 'offline', 'unauthorized', 'degraded'].includes(row.status) ? row.status : 'offline',
    capabilities,
    createdAt: typeof row.createdAt === 'string' ? row.createdAt : '',
    lastCheckedAt: typeof row.lastCheckedAt === 'string' ? row.lastCheckedAt : undefined,
    version: typeof row.version === 'string' ? redactSecrets(row.version) : undefined,
    revision,
    importedUsage: isUsage(row.importedUsage) ? row.importedUsage : undefined,
  }
}

function validRows(rows: unknown[]): PlatformConnection[] {
  const seen = new Set<string>()
  return rows.map(decode).filter((row): row is PlatformConnection => {
    if (!row || seen.has(row.id)) return false
    seen.add(row.id)
    return true
  })
}

function createConnection(input: AddConnectionInput): PlatformConnection {
  const urls = normalizeBaseUrl(input.baseUrl)
  const id = globalThis.crypto.randomUUID()
  if (input.authMode !== 'admin-api-key' && input.authMode !== 'jwt') throw new Error('Invalid auth mode')
  return {
    id, authRef: 'conn:' + id, name: redactSecrets(input.name.trim()) || urls.origin,
    baseUrl: urls.siteBase, origin: urls.origin, apiBase: urls.apiBase,
    authMode: input.authMode, readOnly: input.readOnly !== false,
    persistSecrets: input.lockSecrets ? true : input.persistSecrets !== false,
    lockSecrets: Boolean(input.lockSecrets), alertsEnabled: Boolean(input.alertsEnabled),
    status: 'offline', capabilities: {}, createdAt: new Date().toISOString(),
  }
}

export class ConnectionRegistry {
  private pending: Promise<void> = Promise.resolve()

  constructor(private readonly storage: KeyValueStorage) {}

  private mutate<T>(apply: (rows: unknown[]) => T): Promise<T> {
    const task = this.pending.then(async () => {
      const current = await this.storage.get(CONNECTIONS_KEY)
      if (current !== undefined && !Array.isArray(current)) {
        throw Object.assign(new Error('Unsupported connection storage format'), { code: 'STORAGE_SCHEMA' })
      }
      const rows = [...(current ?? [])]
      const result = apply(rows)
      await this.storage.set(CONNECTIONS_KEY, rows)
      return result
    })
    this.pending = task.then(() => {}, () => {})
    return task
  }

  async inspect() {
    await this.pending
    const rows = await this.storage.get(CONNECTIONS_KEY)
    const unsupported = rows !== undefined && !Array.isArray(rows)
    const sites = Array.isArray(rows) ? validRows(rows) : []
    return { sites, unsupported, ignored: Array.isArray(rows) ? rows.length - sites.length : 0 }
  }

  async list(): Promise<PlatformConnection[]> {
    return (await this.inspect()).sites
  }

  async get(id: string): Promise<PlatformConnection | undefined> {
    return (await this.list()).find(c => c.id === id)
  }

  add(input: AddConnectionInput): Promise<PlatformConnection> {
    return this.mutate(rows => {
      const connection = createConnection(input)
      rows.push(connection)
      return connection
    })
  }

  importSnapshot(input: unknown) {
    const snapshot = validateSnapshot(input)
    return this.mutate(rows => {
      const { added, skipped, overLimit } = previewMerge(snapshot, validRows(rows))
      if (overLimit) throw Object.assign(new Error('Too many sites'), { code: 'SITE_LIMIT' })
      for (const site of added) {
        const connection = createConnection({
          name: site.origin, baseUrl: site.origin, authMode: site.authMode, persistSecrets: false,
        })
        if (site.usage) connection.importedUsage = site.usage
        rows.push(connection)
      }
      return { added: added.length, skipped }
    })
  }

  update(id: string, patch: Partial<PlatformConnection>, expected?: PlatformConnection): Promise<PlatformConnection> {
    return this.commit(id, patch, expected)
  }

  activateCredentials(expected: PlatformConnection, revision: string, persistSecrets: boolean, lockSecrets: boolean) {
    return this.commit(expected.id, { persistSecrets, lockSecrets }, expected, revision)
  }

  private commit(id: string, patch: Partial<PlatformConnection>, expected?: PlatformConnection, revision?: string) {
    return this.mutate(rows => {
      const index = rows.findIndex(row => decode(row)?.id === id)
      const current = decode(rows[index])
      if (!current) throw new Error('Connection not found')
      if (expected && (expected.revision !== current.revision || expected.authRef !== current.authRef
        || expected.baseUrl !== current.baseUrl || expected.authMode !== current.authMode)) throw new Error('Connection changed')
      const next = {
        ...current, ...patch, id, revision: revision ?? current.revision,
        authRef: revision ? credentialRef(id, revision) : current.authRef,
      }
      if (next.baseUrl !== current.baseUrl || next.authMode !== current.authMode) {
        throw new Error('Add a new connection to change the API target')
      }
      const checked = decode(next)
      if (!checked) throw new Error('Invalid connection')
      rows[index] = { ...Object(rows[index]), ...checked }
      return checked
    })
  }

  remove(id: string): Promise<void> {
    return this.mutate(rows => {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (decode(rows[i])?.id === id) rows.splice(i, 1)
      }
    })
  }
}

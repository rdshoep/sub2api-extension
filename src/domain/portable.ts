import type { AuthMode, PlatformConnection, UsageSummary } from './models'

export interface PortableSite {
  origin: string
  authMode: AuthMode
  usage: UsageSummary | null
}

export interface PortableSnapshot {
  version: 1
  sites: PortableSite[]
}

export const MAX_IMPORT_BYTES = 512 * 1024
export const MAX_SITES = 1000
const HEADER = 'version,origin,authMode,date,requests,tokens,actualCost'

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)))
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isUsage(value: unknown): value is UsageSummary {
  return exact(value, ['date', 'requests', 'tokens', 'actualCost'])
    && typeof value.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.date)
    && Number.isFinite(Date.parse(value.date)) && new Date(value.date).toISOString().startsWith(value.date)
    && count(value.requests) && count(value.tokens)
    && typeof value.actualCost === 'number' && Number.isFinite(value.actualCost) && value.actualCost >= 0
}

function isOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 300 || !/^https?:\/\/[a-z0-9.\-:[\]]+$/.test(value)) return false
  try {
    return new URL(value).origin === value
  } catch {
    return false
  }
}

function invalid(): never {
  throw Object.assign(new Error('Invalid offline snapshot'), { code: 'INVALID_SNAPSHOT' })
}

export function validateSnapshot(value: unknown): PortableSnapshot {
  if (!exact(value, ['version', 'sites']) || value.version !== 1 || !Array.isArray(value.sites)
    || value.sites.length > MAX_SITES) return invalid()
  const sites = value.sites.map((site): PortableSite => {
    if (!exact(site, ['origin', 'authMode', 'usage']) || !isOrigin(site.origin)
      || (site.authMode !== 'admin-api-key' && site.authMode !== 'jwt')
      || (site.usage !== null && !isUsage(site.usage))) return invalid()
    return { origin: site.origin, authMode: site.authMode, usage: site.usage }
  })
  return { version: 1, sites }
}

export function makeSnapshot(connections: PlatformConnection[], usage: Map<string, UsageSummary>): PortableSnapshot {
  return validateSnapshot({
    version: 1,
    sites: connections.map(c => ({
      origin: c.origin, authMode: c.authMode, usage: usage.get(c.id) ?? c.importedUsage ?? null,
    })),
  })
}

export function previewMerge(snapshot: PortableSnapshot, existing: Array<{ origin: string }>) {
  const origins = new Set(existing.map(c => c.origin))
  const added = snapshot.sites.filter(({ origin }) => {
    if (origins.has(origin)) return false
    origins.add(origin)
    return true
  })
  return { added, skipped: snapshot.sites.length - added.length, overLimit: existing.length + added.length > MAX_SITES }
}

export function encodeSnapshot(snapshot: PortableSnapshot, format: 'json' | 'csv'): string {
  const safe = validateSnapshot(snapshot)
  if (format === 'json') return JSON.stringify(safe, null, 2)
  return [HEADER, ...safe.sites.map(({ origin, authMode, usage }) =>
    [1, origin, authMode, usage?.date, usage?.requests, usage?.tokens, usage?.actualCost].join(','))].join('\r\n')
}

export function decodeSnapshot(input: string): PortableSnapshot {
  if (new TextEncoder().encode(input).length > MAX_IMPORT_BYTES) return invalid()
  const text = input.replace(/^\uFEFF/, '').trim()
  if (text.startsWith('{')) {
    try {
      return validateSnapshot(JSON.parse(text))
    } catch {
      return invalid()
    }
  }
  const [header, ...lines] = text.split(/\r?\n/)
  if (header !== HEADER || lines.length > MAX_SITES) return invalid()
  const sites = lines.map(line => {
    const [version, origin, authMode, date, ...numbers] = line.split(',')
    if (version !== '1' || numbers.length !== 3) return invalid()
    if (!date && numbers.every(n => n === '')) return { origin, authMode, usage: null }
    if (!numbers.every(n => /^(0|[1-9]\d*)(\.\d+)?(e[+-]?\d+)?$/.test(n))) return invalid()
    const [requests, tokens, actualCost] = numbers.map(Number)
    return { origin, authMode, usage: { date, requests, tokens, actualCost } }
  })
  return validateSnapshot({ version: 1, sites })
}

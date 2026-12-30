import type { NormalizedAccount, NormalizedError, NormalizedUser, TodaySnapshot, TrendPoint } from '@/domain/models'

function validPoint(point: TrendPoint) {
  return typeof point?.at === 'string' && Number.isFinite(point.tokens) && Number.isFinite(point.requests)
}

export function validOverview(value: TodaySnapshot, id: string): boolean {
  return value?.connectionId === id && typeof value.date === 'string' && typeof value.fetchedAt === 'string'
    && [value.requests, value.tokens, value.actualCost].every(Number.isFinite)
    && [value.accountCost, value.errorCount, value.rpm, value.tpm, value.normalAccounts,
      value.rateLimitedAccounts, value.errorAccounts].every(n => n == null || Number.isFinite(n))
    && Array.isArray(value.models) && value.models.every(m => typeof m?.model === 'string'
      && [m.requests, m.tokens, m.actualCost].every(Number.isFinite))
    && Array.isArray(value.trend) && value.trend.every(validPoint)
    && Array.isArray(value.userSeries) && value.userSeries.every(s => typeof s?.label === 'string'
      && Array.isArray(s.points) && s.points.every(validPoint))
}

export function validAccounts(value: NormalizedAccount[], id: string): boolean {
  return Array.isArray(value) && value.every(a => a?.connectionId === id && a.uid === id + ':' + a.id
    && Number.isSafeInteger(a.id) && typeof a.name === 'string' && !('raw' in a)
    && typeof a.upstreamPlatform === 'string' && Array.isArray(a.quotaWindows)
    && a.quotaWindows.every(w => typeof w?.id === 'string' && typeof w.label === 'string'
      && ['healthy', 'warning', 'critical', 'exhausted', 'unlimited', 'unknown', 'stale', 'over-limit'].includes(w.state)
      && (w.remainingPercent == null || (Number.isFinite(w.remainingPercent) && w.remainingPercent >= 0 && w.remainingPercent <= 100))
      && (w.remainingSeconds == null || (Number.isFinite(w.remainingSeconds) && Math.abs(w.remainingSeconds) < 1e10))
      && (w.resetAt == null || typeof w.resetAt === 'string')
      && (!w.previous || (Number.isFinite(w.previous.at) && Number.isFinite(w.previous.remaining)))))
}

export function validUsers(value: NormalizedUser[], id: string): boolean {
  return Array.isArray(value) && value.every(u => u?.connectionId === id && u.uid === id + ':' + u.id
    && Number.isSafeInteger(u.id) && !('raw' in u) && typeof u.email === 'string' && Number.isFinite(u.balance))
}

export function validErrors(value: { items: NormalizedError[] }, id: string): boolean {
  return Array.isArray(value?.items) && value.items.every(e => e?.connectionId === id
    && typeof e.summary === 'string' && typeof e.message === 'string')
}

import type { NormalizedAccount, QuotaWindow } from './models'
import { DEFAULT_FRESHNESS_MS } from './quota'

export type QuotaSort = 'default' | 'remaining' | 'urgent'

function observedAt(window: QuotaWindow): number {
  return Date.parse(window.updatedAt ?? '')
}

export function resetTime(window: QuotaWindow): number | null {
  const absolute = Date.parse(window.resetAt ?? '')
  if (Number.isFinite(absolute)) return absolute
  const at = observedAt(window)
  if (window.remainingSeconds == null || !Number.isFinite(window.remainingSeconds)) return null
  const relative = at + Math.max(0, window.remainingSeconds) * 1000
  return Number.isFinite(new Date(relative).getTime()) ? relative : null
}

function usable(window: QuotaWindow): boolean {
  return !['stale', 'unknown', 'unlimited'].includes(window.state)
    && Number.isFinite(window.remainingPercent) && Number.isFinite(observedAt(window))
}

export function withHistory(accounts: NormalizedAccount[], last: NormalizedAccount[] = [], now = Date.now()) {
  const previous = new Map(last.map(a => [a.uid, a]))
  return accounts.map(account => ({
    ...account,
    quotaWindows: account.quotaWindows.map(window => {
      const current = { ...window, updatedAt: window.updatedAt ?? new Date(now).toISOString() }
      const old = previous.get(account.uid)?.quotaWindows.find(w => w.id === window.id)
      if (!old || !usable(old) || !usable(current)) return current
      const from = observedAt(old)
      const to = observedAt(current)
      if (from > now) return current
      if (to < from) return old
      const end = resetTime(old)
      const next = resetTime(current)
      if (old.remainingPercent! < current.remainingPercent! || (end !== null && end <= to)
        || (end !== null && next !== null && Math.abs(end - next) > 60_000)) return current
      if (to === from) {
        return old.remainingPercent === current.remainingPercent ? { ...current, previous: old.previous } : current
      }
      return { ...current, previous: { at: from, remaining: old.remainingPercent! } }
    }),
  }))
}

export function forecast(window: QuotaWindow, threshold: number, now = Date.now()) {
  const at = observedAt(window)
  const reset = resetTime(window)
  const resetSeconds = reset === null ? null : Math.max(0, Math.ceil((reset - now) / 1000))
  const valid = usable(window) && now >= at && now - at <= DEFAULT_FRESHNESS_MS && resetSeconds !== 0
  const remaining = valid ? window.remainingPercent! : null
  const previous = window.previous
  let rate: number | null = null
  if (remaining !== null && previous && previous.remaining >= remaining && previous.remaining <= 100
    && at > previous.at && at - previous.at <= 24 * 3600_000) {
    rate = (previous.remaining - remaining) * 3600_000 / (at - previous.at)
  }
  const seconds = remaining === 0 ? 0 : remaining !== null && rate !== null && rate > 0
    ? Math.max(0, Math.ceil(remaining * 3600 / rate - (now - at) / 1000)) : null
  const beforeReset = seconds !== null && resetSeconds !== null && seconds < resetSeconds
  return { window, rate, seconds, resetSeconds, remaining, beforeReset,
    alert: remaining !== null && (remaining <= threshold || beforeReset) }
}

export function accountRisk(account: NormalizedAccount, threshold: number, now: number) {
  const windows = account.quotaWindows.map(w => forecast(w, threshold, now))
  const remaining = Math.min(...windows.map(w => w.remaining ?? Infinity))
  const urgent = Math.min(...windows.map(w => w.beforeReset || w.resetSeconds === null ? w.seconds ?? Infinity : Infinity))
  return { windows, remaining, urgent, alert: windows.some(w => w.alert) }
}

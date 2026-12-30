import { describe, expect, it } from 'vitest'
import { accountRisk, forecast, withHistory } from '@/domain/forecast'
import type { NormalizedAccount, QuotaWindow } from '@/domain/models'

const now = Date.parse('2026-12-30T02:00:00Z')
const hour = 3600_000
const iso = (at: number) => new Date(at).toISOString()

function windowAt(remaining = 20, at = now): QuotaWindow {
  return { id: 'five-hour', label: '5h', state: 'healthy', remainingPercent: remaining, updatedAt: iso(at), resetAt: iso(now + 2 * hour) }
}

function account(window: QuotaWindow, connectionId = 'alpha'): NormalizedAccount {
  return { uid: connectionId + ':1', id: 1, name: 'Demo', status: 'active', upstreamPlatform: 'openai', connectionId, quotaWindows: [window] }
}

function sample(current: NormalizedAccount[], previous: NormalizedAccount[]) {
  return withHistory(current, previous, now)
}

describe('quota projections', () => {
  it('recovers from a future cached timestamp without creating a negative interval', () => {
    const [a] = sample([account(windowAt())], [account(windowAt(60, now + hour))])
    expect(a.quotaWindows[0]).toEqual(windowAt())
    expect(accountRisk(a, 10, now).windows[0].rate).toBeNull()
  })

  it('compares percentage points per hour to the reset and ticks both deadlines', () => {
    const [a] = sample([account(windowAt())], [account(windowAt(35, now - hour / 2))])
    const risk = accountRisk(a, 10, now)
    expect(risk).toMatchObject({ remaining: 20, urgent: 2400, alert: true })
    expect(risk.windows[0]).toMatchObject({ rate: 30, seconds: 2400, resetSeconds: 7200, beforeReset: true })
    expect(forecast(a.quotaWindows[0], 10, now + 60_000)).toMatchObject({ seconds: 2340, resetSeconds: 7140 })
  })

  it('handles a reset before depletion, no burn and an inclusive threshold', () => {
    const [a] = sample([account(windowAt())], [account(windowAt(25, now - hour))])
    expect(accountRisk(a, 15, now)).toMatchObject({ urgent: Infinity, alert: false })
    expect(accountRisk(a, 20, now).alert).toBe(true)
    const w = { ...windowAt(), previous: { at: now - hour, remaining: 20 } }
    expect(forecast(w, 0, now)).toMatchObject({ rate: 0, seconds: null })
    expect(forecast(windowAt(0), 0, now)).toMatchObject({ seconds: 0, alert: true })
  })

  it('preserves the previous sample on cache replay and rejects out-of-order observations', () => {
    const [a] = sample([account(windowAt())], [account(windowAt(60, now - hour))])
    expect(sample([account(windowAt())], [a])).toEqual([a])
    expect(sample([account(windowAt(5, now - 500))], [a])[0].quotaWindows).toEqual(a.quotaWindows)
  })

  it('resets history at replenishment, a new window or a changed site', () => {
    for (const prior of [account(windowAt(8, now - hour)), account(windowAt(45, now - hour), 'beta'),
      account({ ...windowAt(45, now - hour), resetAt: iso(now) }),
      account({ ...windowAt(45, now - hour), id: 'seven-day' })]) {
      const [a] = sample([account(windowAt())], [prior])
      expect(accountRisk(a, 1, now).windows[0].rate).toBeNull()
    }
  })

  it.each(['stale', 'unknown'] as const)('preserves newer alerts when a delayed %s sample arrives', state => {
    const recent = account({ ...windowAt(8, now - 10_000), state: 'critical', previous: { at: now - hour, remaining: 50 } })
    const delayed = account({ ...windowAt(70, now - 20 * 60_000), state })
    const [kept] = sample([delayed], [recent])
    expect(kept.quotaWindows).toEqual(recent.quotaWindows)
    expect(accountRisk(kept, 15, now).alert).toBe(true)
    expect(accountRisk(kept, 15, now + hour).alert).toBe(false)
    const [replenished] = sample([account(windowAt(90))], [kept])
    expect(accountRisk(replenished, 15, now)).toMatchObject({ alert: false, remaining: 90, windows: [{ rate: null }] })
  })

  it('rejects history across a full five-hour period even when reset times are missing', () => {
    const latest = { ...windowAt(), resetAt: null }
    const previous = { ...windowAt(60, now - 6 * hour), resetAt: null }
    const [a] = sample([account(latest)], [account(previous)])
    expect(a.quotaWindows[0].previous).toBeUndefined()
    expect(forecast({ ...latest, previous: { at: now - 5 * hour, remaining: 60 } }, 15, now))
      .toMatchObject({ rate: null, seconds: null })
  })

  it.each(['unknown', 'unlimited', 'stale'] as const)('does not flag %s data', state => {
    expect(forecast({ ...windowAt(1), state }, 15, now)).toMatchObject({ remaining: null, alert: false, rate: null })
  })

  it('uses a relative reset only from its observation time and hides expired estimates', () => {
    const w = { ...windowAt(1), resetAt: null, remainingSeconds: 60 }
    expect(forecast(w, 15, now + 1000).resetSeconds).toBe(59)
    expect(forecast(w, 15, now + 61_000)).toMatchObject({ resetSeconds: 0, alert: false })
    expect(forecast(windowAt(1), 15, now + hour).alert).toBe(false)
    expect(forecast({ ...w, updatedAt: 'bad' }, 15, now).remaining).toBeNull()
  })
})

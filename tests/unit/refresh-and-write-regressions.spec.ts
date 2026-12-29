import { describe, expect, it, vi } from 'vitest'
import { handleRpc } from '@/core/messaging/handlers'
import type { AccountsResult, RpcMethod } from '@/core/messaging/protocol'
import { accountRisk } from '@/domain/forecast'
import { normalizeUsageWindows } from '@/providers/sub2api/normalizers'
import { createTestKernel } from '../helpers/kernel'
import { ALPHA_ORIGIN } from '../mocks/fixtures'

const input = { name: 'Alpha', baseUrl: ALPHA_ORIGIN, authMode: 'jwt' as const, secret: 'synthetic-alpha', readOnly: false }

describe('quota history through RPC and persisted reads', () => {
  it.each(['stale', 'unknown'])('keeps a low reading after delayed %s data, then accepts replenishment', async state => {
    const { kernel } = createTestKernel()
    const { id } = await kernel.addConnection(input)
    const now = Date.now()
    function batch(ageMs: number, utilization?: number) {
      const updatedAt = new Date(now - ageMs).toISOString()
      const windows = normalizeUsageWindows('openai', { updated_at: updatedAt, five_hour: { utilization } })
      return { 1: { updatedAt, windows } }
    }
    const initial = batch(10_000, 92)
    const delayed = batch(1_200_000, state === 'stale' ? 30 : undefined)
    expect(delayed[1].windows[0].state).toBe(state)
    vi.spyOn(kernel.adapter, 'getAccountQuotaBatch')
      .mockResolvedValueOnce(initial).mockResolvedValueOnce(delayed).mockResolvedValueOnce(batch(0, 10))
    async function read(cacheOnly = false) {
      const result = await handleRpc(kernel, { id: 'list', method: 'accounts.list', payload: { connectionId: id, cacheOnly } })
      if (!result.ok) throw new Error(result.error.kind)
      return (result.data as AccountsResult).items.find(a => a.id === 1)!
    }
    const recent = await read()
    expect(recent.updatedAt).toBe(initial[1].updatedAt)
    for (const row of [recent, await read(), await read(true)]) {
      expect(row.updatedAt).toBe(recent.updatedAt)
      expect(row.quotaWindows[0]).toEqual(initial[1].windows[0])
      expect(accountRisk(row, 15, now)).toMatchObject({ alert: true, remaining: 8 })
    }
    for (const row of [await read(), await read(true)]) {
      expect(accountRisk(row, 15, now)).toMatchObject({ alert: false, remaining: 90 })
      expect(row.quotaWindows[0].previous).toBeUndefined()
    }
  })
})

describe('write serialization', () => {
  it.each([
    ['users.adjustBalance', '/users/10/balance'],
    ['users.resetQuota', '/users/10/platform-quotas/reset'],
    ['accounts.resetQuota', '/accounts/1/reset-quota'],
  ] as const)('rejects a second %s RPC while the first pre-read is pending', async (method: RpcMethod, path) => {
    const { kernel } = createTestKernel()
    const { id } = await kernel.addConnection(input)
    const payload = { connectionId: id, userId: 10, accountId: 1, operation: 'add', amount: 5, reason: 'synthetic',
      platform: 'openai', window: 'daily' }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const original = kernel.http.request.bind(kernel.http)
    const requests = vi.spyOn(kernel.http, 'request').mockImplementationOnce(async request => {
      started()
      await gate
      return original(request)
    })
    const first = handleRpc(kernel, { id: 'first', method, payload })
    await ready
    const second = await handleRpc(kernel, { id: 'second', method, payload })
    expect(second).toMatchObject({ ok: false, error: { code: 'IN_FLIGHT' } })
    expect(requests).toHaveBeenCalledTimes(1)
    release()
    expect(await first).toMatchObject({ ok: true })
    expect(requests.mock.calls.filter(([r]) => r.method === 'POST' && r.path.endsWith(path))).toHaveLength(1)
    expect(await kernel.audit.list()).toMatchObject([{ connectionId: id, result: 'success' }])
    if (method === 'users.adjustBalance') {
      expect(await kernel.audit.list()).toMatchObject([{ before: { balance: 12.5 }, after: { balance: 17.5 } }])
    }
  })

  it('releases the guard after a pre-read failure', async () => {
    const { kernel } = createTestKernel()
    const { id } = await kernel.addConnection(input)
    const payload = { connectionId: id, userId: 10, operation: 'add' as const, amount: 2, reason: 'synthetic' }
    vi.spyOn(kernel.adapter, 'getUser').mockRejectedValueOnce(new Error('Offline'))
    await expect(kernel.adjustUserBalance(payload)).rejects.toThrow('Offline')
    expect(await kernel.adjustUserBalance(payload)).toMatchObject({ after: { balance: 14.5 } })
    expect(await kernel.audit.list()).toHaveLength(1)
  })

  it('preserves concurrent audit entries even after an earlier write fails', async () => {
    const { kernel, local } = createTestKernel()
    const append = (target: string) => kernel.audit.append({
      connectionId: 'a', action: 'user.balance.adjust', target, reason: 'test', result: 'success',
      before: { balance: 1 }, after: { balance: 2 },
    })
    vi.spyOn(local, 'set').mockRejectedValueOnce(new Error('Storage full'))
    const writes = await Promise.allSettled([append('first'), append('second'), append('third')])
    expect(writes.map(w => w.status)).toEqual(['rejected', 'fulfilled', 'fulfilled'])
    expect((await kernel.audit.list()).map(row => row.target)).toEqual(['third', 'second'])
  })
})

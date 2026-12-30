import { afterEach, describe, expect, it, vi } from 'vitest'
import { TypedHttpClient } from '@/core/http/client'
import { redactSecrets } from '@/core/security/redact'
import { allSettledMap } from '@/domain/aggregate'
import { createTestKernel } from '../helpers/kernel'
import { ALPHA_ORIGIN, BETA_ORIGIN } from '../mocks/fixtures'

const input = { name: 'Alpha', baseUrl: ALPHA_ORIGIN, authMode: 'admin-api-key' as const, secret: 'synthetic-only' }
const request = { apiBase: ALPHA_ORIGIN, path: '/test', auth: { mode: input.authMode, secret: input.secret } }

afterEach(() => { vi.useRealTimers() })

describe('bounded reads', () => {
  it('backs off exponentially on 429 and 5xx, then recovers', async () => {
    vi.useFakeTimers()
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ code: 0, data: 42 }))
    const result = expect(new TypedHttpClient({ fetchImpl }).request(request)).resolves.toMatchObject({ data: 42 })
    await vi.advanceTimersByTimeAsync(249)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(500)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await result
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never replays a write or returns a reflected credential', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ message: input.secret, code: input.secret }, { status: 503 }))
    const result = await new TypedHttpClient({ fetchImpl }).request({ ...request, method: 'POST' }).catch(e => e)
    expect(result.structured.status).toBe(503)
    expect(JSON.stringify(result)).not.toContain(input.secret)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('times out even if the transport ignores cancellation', async () => {
    vi.useFakeTimers()
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}))
    const done = expect(new TypedHttpClient({ fetchImpl }).request({ ...request, timeoutMs: 100 }))
      .rejects.toMatchObject({ structured: { kind: 'timeout' } })
    await vi.advanceTimersByTimeAsync(100)
    await done
    expect(vi.getTimerCount()).toBe(0)
  })

  it('aborts backoff promptly and clears every timer', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const fetchImpl = vi.fn(async () => new Response('', { status: 429 }))
    const done = expect(new TypedHttpClient({ fetchImpl }).request({ ...request, signal: controller.signal }))
      .rejects.toMatchObject({ structured: { kind: 'canceled' } })
    await vi.advanceTimersByTimeAsync(1)
    controller.abort()
    await done
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears successful deadlines and isolates a stuck site', async () => {
    vi.useFakeTimers()
    const results = allSettledMap([{ id: 'good' }, { id: 'slow' }], async id =>
      id === 'good' ? 10 : new Promise<number>(() => {}), 50)
    await vi.advanceTimersByTimeAsync(1)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(49)
    expect(await results).toMatchObject([{ data: 10 }, { error: { code: 'TIMEOUT' } }])
  })
})

describe('connection lifecycle', () => {
  it('deduplicates concurrent probes and blocks simultaneous credential changes', async () => {
    const { kernel } = createTestKernel()
    const site = await kernel.addConnection(input)
    const probe = vi.spyOn(kernel.adapter, 'probeConnection')
    await Promise.all([kernel.testConnection(site.id), kernel.testConnection(site.id)])
    expect(probe).toHaveBeenCalledTimes(1)
    const [first, second] = await Promise.allSettled([
      kernel.putSecret(site.id, 'synthetic-replacement', site.origin + '/'), kernel.putSecret(site.id, 'synthetic-conflict', site.origin + '/'),
    ])
    expect(first.status).toBe('fulfilled')
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'IN_FLIGHT' } })
  })

  it('removes unlabelled credential echoes from audit fields and error records', async () => {
    const { kernel } = createTestKernel()
    const site = await kernel.addConnection({ ...input, readOnly: false })
    await kernel.adjustUserBalance({ connectionId: site.id, userId: 10, operation: 'set', amount: 10, reason: input.secret })
    expect(JSON.stringify(await kernel.audit.list())).not.toContain(input.secret)
    const error = await kernel.getErrorDetail(site.id, 99, 'request')
    expect(error.detail).not.toMatch(/should-not-leak|secret-value|session=abc/)
  })
})

describe('isolated refresh failures', () => {
  it('keeps healthy results on corrupt data or full cache storage', async () => {
    const { kernel, local } = createTestKernel()
    const a = await kernel.addConnection(input)
    const b = await kernel.addConnection({ ...input, name: 'Beta', baseUrl: BETA_ORIGIN })
    const read = kernel.adapter.listAccounts.bind(kernel.adapter)
    vi.spyOn(kernel.adapter, 'listAccounts').mockImplementation(async ctx => {
      if (ctx.connection.id === b.id) throw new Error('Cookie: session=do-not-expose')
      return read(ctx)
    })
    vi.spyOn(local, 'set').mockRejectedValue(new Error('Storage quota exceeded'))
    const accounts = await kernel.listAccounts()
    expect(accounts.items.map(account => account.connectionId)).toEqual([a.id, a.id])
    expect(accounts.failures).toMatchObject([{ connectionId: b.id }])
    expect(JSON.stringify(accounts)).not.toContain('do-not-expose')
    const overview = await kernel.getOverview()
    expect(overview.aggregated.requests).toBe(150)
    expect(overview.aggregated.failures).toHaveLength(1)
  })

  it('reports damaged metadata without exposing it or erasing hidden rows', async () => {
    const { kernel, local } = createTestKernel()
    const site = await kernel.connections.add(input)
    const invalid = { ...site, schemaVersion: 3, id: 'future', authRef: 'conn:future', secret: 'hidden-value' }
    await local.set('connections:v1', [invalid, site, site])
    expect(await kernel.connections.inspect()).toMatchObject({ ignored: 2, unsupported: false })
    await kernel.connections.update(site.id, { name: 'Changed' })
    expect(JSON.stringify(await kernel.connections.list())).not.toContain('hidden-value')
    expect(await local.get('connections:v1')).toContainEqual(invalid)
  })

  it('deduplicates active quota refreshes and releases their keys after failure', async () => {
    const { kernel } = createTestKernel()
    const site = await kernel.addConnection(input)
    const refresh = vi.spyOn(kernel.adapter, 'refreshAccountQuota').mockRejectedValueOnce(new Error('Offline'))
    const result = await Promise.allSettled([kernel.refreshAccountQuota(site.id, 1), kernel.refreshAccountQuota(site.id, 1)])
    expect(result.map(entry => entry.status)).toEqual(['rejected', 'rejected'])
    await kernel.refreshAccountQuota(site.id, 1)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('does not persist raw API responses or unmasked audit fields', async () => {
    const { kernel, local } = createTestKernel()
    const site = await kernel.addConnection(input)
    await kernel.listAccounts()
    await kernel.listUsers()
    await kernel.audit.append({ connectionId: site.id, action: 'test', target: 'api_key=leak-1',
      reason: 'authorization: Bearer leak-2', before: { 'X-Api-Key': 'leak-3' },
      after: { deeper: [{ Cookie: 'leak-4' }] }, result: 'success' })
    const entries = Object.entries(await local.getAll()).filter(([k]) => k.startsWith('query-cache:') || k.startsWith('audit:'))
    expect(entries).toHaveLength(3)
    expect(JSON.stringify(entries)).not.toMatch(/"raw":|leak-|synthetic-only/)
  })

  it('honors Retry-After and caps read-only POST retries', async () => {
    vi.useFakeTimers()
    const fetchImpl = vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '1' } }))
    const done = expect(new TypedHttpClient({ fetchImpl }).request({ ...request, method: 'POST', retryReadOnlyPost: true }))
      .rejects.toMatchObject({ structured: { kind: 'rate_limited' } })
    await vi.advanceTimersByTimeAsync(999)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1001)
    await done
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('synchronization and privacy', () => {
  it('merges concurrent registry changes and tolerates an isolated corrupt row', async () => {
    const { kernel, local } = createTestKernel()
    const [a, b] = await Promise.all([kernel.connections.add(input), kernel.connections.add({ ...input, baseUrl: BETA_ORIGIN })])
    expect(await kernel.connections.list()).toHaveLength(2)
    await local.set('connections:v1', [null, { ...a, secret: input.secret }, { ...b, apiBase: ALPHA_ORIGIN }])
    const rows = await kernel.connections.list()
    expect(rows).toHaveLength(1)
    expect(JSON.stringify(rows)).not.toContain(input.secret)
    expect(rows[0].id).toBe(a.id)
  })

  it('refuses to overwrite an unknown registry format', async () => {
    const { kernel, local } = createTestKernel()
    const future = { version: 99, rows: [] }
    await local.set('connections:v1', future)
    expect(await kernel.connections.list()).toEqual([])
    await expect(kernel.connections.add(input)).rejects.toMatchObject({ code: 'STORAGE_SCHEMA' })
    expect(await local.get('connections:v1')).toEqual(future)
  })

  it('shares account reads across overview and account scopes and separates filters', async () => {
    const { kernel } = createTestKernel()
    const site = await kernel.addConnection(input)
    const list = vi.spyOn(kernel.adapter, 'listAccounts')
    await Promise.all([kernel.getOverview(), kernel.listAccounts(), kernel.listAccounts(site.id)])
    expect(list).toHaveBeenCalledTimes(1)
    await expect(kernel.listAccounts(site.id, { search: 'other' }, true)).rejects.toMatchObject({ code: 'NO_CACHE' })
    await kernel.listAccounts()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('rejects stale responses after a credential change, including late cache writes', async () => {
    const { kernel } = createTestKernel()
    const site = await kernel.addConnection(input)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    vi.spyOn(kernel.adapter, 'listAccounts').mockImplementationOnce(async () => {
      started()
      await gate
      return { items: [], total: 0 }
    })
    const older = kernel.listAccounts(site.id)
    await ready
    await kernel.putSecret(site.id, 'synthetic-next', site.origin + '/')
    const fresh = await kernel.listAccounts(site.id)
    release()
    expect(await older).toMatchObject({ items: [], failures: [{ connectionId: site.id }] })
    expect(await kernel.persist.get(`accounts:${site.id}:initial:`)).toBeUndefined()
    const current = (await kernel.connections.get(site.id))!
    expect(current.revision).toBeDefined()
    expect(await kernel.persist.get(`accounts:${site.id}:${current.revision}:`)).toEqual(fresh.items)
    expect(fresh.items).toHaveLength(2)
    expect((await kernel.listAccounts(site.id, {}, true)).items).toEqual(fresh.items)
  })

  it('masks compound cookies, quoted fields, query parameters, nested API keys and JWTs', () => {
    const safe = redactSecrets({ headers: { 'Set-Cookie': 'a=leak1; b=leak2', 'X-API-Key': 'leak3' },
      nested: [{ refreshToken: 'leak4' }], detail: 'GET /?access_token=leak5&x=1', token: 'leak6',
      body: 'eyJhbGciOiJub25lIn0.eyJpZCI6MX0.leak7' })
    expect(safe).not.toContain('leak')
    expect(redactSecrets('Cookie: a=leak1; b=leak2')).not.toContain('leak')
  })
})

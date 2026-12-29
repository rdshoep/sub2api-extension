import { describe, expect, it, vi } from 'vitest'
import { decodeSnapshot, encodeSnapshot, MAX_IMPORT_BYTES, previewMerge, validateSnapshot } from '@/domain/portable'
import { handleRpc } from '@/core/messaging/handlers'
import { createTestKernel } from '../helpers/kernel'
import { ALPHA_ORIGIN, BETA_ORIGIN } from '../mocks/fixtures'

const usage = { date: '2026-12-30', requests: 100, tokens: 5000, actualCost: 1.25 }
const site = { origin: ALPHA_ORIGIN, authMode: 'jwt' as const, usage }
const snapshot = { version: 1 as const, sites: [site, { ...site, origin: BETA_ORIGIN, usage: null }] }

describe('portable snapshots', () => {
  it.each(['json', 'csv'] as const)('round trips %s including a missing usage snapshot', format => {
    expect(decodeSnapshot(encodeSnapshot(snapshot, format))).toEqual(snapshot)
  })

  it.each([
    { secret: 'must-reject' }, { authRef: 'must-reject' }, { readOnly: false }, { authMode: 'other' },
    { origin: 'https://user:{{PASSWORD_df7kbjx1}}@example.test' }, { origin: 'https://example.test/path' },
    { origin: 'https://example.test?key=bad' }, { origin: 'javascript:alert(1)' },
    { usage: { ...usage, tokens: -1 } }, { usage: { ...usage, date: '2026-02-29' } },
    { usage: { ...usage, requests: 1.2 } }, { usage: { ...usage, actualCost: Infinity } },
    { usage: { ...usage, cookie: 'must-reject' } },
  ])('rejects invalid site fields %j', extra => {
    expect(() => validateSnapshot({ version: 1, sites: [{ ...site, ...extra }] })).toThrow()
  })

  it('rejects incompatible, oversized, formula and malformed input', () => {
    const csv = encodeSnapshot(snapshot, 'csv')
    for (const value of ['{', '{"version":2,"sites":[]}', '{"version":1,"sites":[],"__proto__":{}}',
      ' '.repeat(MAX_IMPORT_BYTES + 1), csv.replace('5000', '=SUM(1)'), csv.replace('jwt', '+cmd'), csv + ',extra']) {
      expect(() => decodeSnapshot(value)).toThrow()
    }
  })

  it('omits names, paths, persisted secrets, raw user records and identifiers at the export boundary', async () => {
    const { kernel } = createTestKernel()
    const added = await kernel.addConnection({
      name: 'private-name', baseUrl: ALPHA_ORIGIN, authMode: 'jwt', secret: 'fake-credential',
    })
    await kernel.getOverview()
    await kernel.connections.add({ name: 'other', baseUrl: BETA_ORIGIN + '/private-path', authMode: 'jwt' })
    const fetch = vi.spyOn(kernel.http, 'request')
    const exported = await kernel.exportSnapshot()
    expect(exported.sites[0].usage).toMatchObject({ requests: 100, tokens: 5000 })
    expect(exported.sites[1].origin).toBe(BETA_ORIGIN)
    for (const format of ['json', 'csv'] as const) {
      const text = encodeSnapshot(exported, format)
      expect(text).not.toMatch(/private|fake-credential|authRef|ops@example|userSeries|cookie/i)
      expect(text).not.toContain(added.id)
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('previews additions and rechecks conflicts inside concurrent, offline merges', async () => {
    const { kernel } = createTestKernel()
    const original = await kernel.connections.add({ name: 'keep me', baseUrl: BETA_ORIGIN, authMode: 'admin-api-key', readOnly: false })
    const candidate = { ...snapshot, sites: [...snapshot.sites, site] }
    expect(previewMerge(candidate, [original])).toEqual({ added: [site], skipped: 2 })
    const fetch = vi.spyOn(kernel.http, 'request')
    const permission = vi.spyOn(kernel.permissions, 'request')
    const [first, second] = await Promise.all([kernel.connections.importSnapshot(candidate), kernel.connections.importSnapshot(candidate)])
    expect(first).toEqual({ added: 1, skipped: 2 })
    expect(second).toEqual({ added: 0, skipped: 3 })
    const [kept, added] = await kernel.connections.list()
    expect(kept).toMatchObject(original)
    expect(added).toMatchObject({ readOnly: true, persistSecrets: false, importedUsage: usage })
    expect(await kernel.vault.getUiStatus(added.authRef)).toMatchObject({ status: 'missing' })
    expect((await kernel.exportSnapshot()).sites[1]).toEqual(site)
    expect(fetch).not.toHaveBeenCalled()
    expect(permission).not.toHaveBeenCalled()
  })

  it('revalidates untrusted RPC input before writing any row', async () => {
    const { kernel } = createTestKernel()
    const bad = { version: 1, sites: [site, { ...site, token: 'synthetic-leak' }] }
    const result = await handleRpc(kernel, { id: 'test', method: 'portable.import', payload: { snapshot: bad } })
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_SNAPSHOT' } })
    expect(JSON.stringify(result)).not.toContain('synthetic-leak')
    expect(await kernel.connections.list()).toEqual([])
  })
})

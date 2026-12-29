import { describe, expect, it, vi } from 'vitest'
import { ConsoleKernel } from '@/core/kernel'
import { CONNECTIONS_KEY, credentialRef } from '@/core/connections/registry'
import { handleRpc } from '@/core/messaging/handlers'
import { createWebextPermissions, requestExactOrigin } from '@/core/security/permissions'
import { memoryStorage } from '@/core/security/storage'
import { createTestKernel } from '../helpers/kernel'
import { ALPHA_ORIGIN, BETA_ORIGIN } from '../mocks/fixtures'

const site = { name: 'Alpha', baseUrl: ALPHA_ORIGIN, authMode: 'jwt' as const, secret: 'synthetic-alpha' }
const origin = ALPHA_ORIGIN + '/'
const replacement = 'synthetic-beta'

describe('exact host access on re-entry', () => {
  it('fails closed when the permissions API is missing', async () => {
    const permissions = createWebextPermissions()
    await expect(requestExactOrigin(permissions, origin)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(await permissions.contains([origin])).toBe(false)
  })

  it('denies missing, mismatched and revoked host access before writing any credential', async () => {
    const { kernel, session } = createTestKernel()
    const connection = await kernel.connections.add(site)
    const contains = vi.spyOn(kernel.permissions, 'contains').mockResolvedValue(false)
    const request = vi.spyOn(kernel.permissions, 'request')
    for (const hostPermissionOrigin of [undefined, BETA_ORIGIN + '/', origin]) {
      const response = await handleRpc(kernel, {
        id: 'save', method: 'secrets.put', payload: { connectionId: connection.id, secret: replacement, hostPermissionOrigin },
      })
      expect(response).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
      expect(JSON.stringify(response)).not.toContain(replacement)
    }
    expect(contains).toHaveBeenCalledExactlyOnceWith([origin])
    expect(request).not.toHaveBeenCalled()
    expect(await session.keys!()).toEqual([])
    expect(await kernel.connections.get(connection.id)).toEqual(connection)
  })
})

describe('credential publication', () => {
  it.each(['session', 'local', 'registry'])('keeps the active version after a failed %s write and restart', async failure => {
    const { kernel, local, session } = createTestKernel()
    const first = await kernel.addConnection(site)
    await kernel.putSecret(first.id, 'synthetic-current', origin)
    const active = (await kernel.connections.get(first.id))!
    const cached = await kernel.listAccounts(first.id)
    const area = failure === 'session' ? session : local
    const write = area.set.bind(area)
    const fault = vi.spyOn(area, 'set').mockImplementation(async (key, value) => {
      if (failure === 'registry' ? key === CONNECTIONS_KEY : key.startsWith('vault:')) throw new Error('Storage full')
      return write(key, value)
    })
    await expect(kernel.putSecret(first.id, replacement, origin)).rejects.toThrow('Storage full')
    fault.mockRestore()
    for (const store of [local, session]) {
      expect(JSON.stringify(await store.getAll())).not.toContain(replacement)
    }
    for (const state of [session, memoryStorage()]) {
      const restarted = new ConsoleKernel({ local, session: state, permissions: kernel.permissions, http: kernel.http })
      const loaded = (await restarted.connections.get(first.id))!
      expect(loaded).toEqual(active)
      expect(await restarted.vault.revealForRequest(loaded.authRef)).toBe('synthetic-current')
      expect(await restarted.listAccounts(first.id, {}, true)).toEqual(cached)
    }
  })

  it('keeps the staged value invisible until the registry commits and excludes competing mode changes', async () => {
    const { kernel, local, session } = createTestKernel()
    const active = await kernel.addConnection(site)
    const write = local.set.bind(local)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let staged!: () => void
    const ready = new Promise<void>(resolve => { staged = resolve })
    vi.spyOn(local, 'set').mockImplementation(async (key, value) => {
      if (key === CONNECTIONS_KEY) {
        staged()
        await gate
      }
      return write(key, value)
    })
    const saving = kernel.putSecret(active.id, replacement, origin)
    await ready
    expect(await kernel.vault.revealForRequest(active.authRef)).toBe(site.secret)
    expect(await local.get(CONNECTIONS_KEY)).toMatchObject([{ authRef: active.authRef }])
    for (const conflict of [
      () => kernel.removeConnection(active.id),
      () => kernel.setConnectionPassword(active.id, 'synthetic-passphrase'),
      () => kernel.clearConnectionPassword(active.id),
    ]) await expect(conflict()).rejects.toMatchObject({ code: 'IN_FLIGHT' })
    release()
    await saving
    const current = (await kernel.connections.get(active.id))!
    expect(current.authRef).toBe(credentialRef(active.id, current.revision!))
    expect(await kernel.vault.revealForRequest(current.authRef)).toBe(replacement)
    for (const store of [local, session]) expect(JSON.stringify(await store.getAll())).not.toContain(site.secret)
  })

  it('retires interrupted stages on restart without touching other sites or the committed version', async () => {
    const { kernel, local, session } = createTestKernel()
    const active = await kernel.addConnection(site)
    const orphan = credentialRef(active.id, crypto.randomUUID())
    await kernel.vault.put(orphan, replacement, true)
    await kernel.vault.put('conn:unknown', 'synthetic-unrelated', true)
    const restarted = new ConsoleKernel({ local, session, permissions: kernel.permissions, http: kernel.http })
    await vi.waitFor(async () => expect(await restarted.vault.revealForRequest(orphan)).toBeNull())
    expect(await restarted.vault.revealForRequest(active.authRef)).toBe(site.secret)
    expect(await restarted.vault.revealForRequest('conn:unknown')).toBe('synthetic-unrelated')
  })

  it('rejects cross-site and mismatched version references and ignores generic credential patches', async () => {
    const { kernel, local } = createTestKernel()
    const a = await kernel.connections.add(site)
    const revision = crypto.randomUUID()
    const patch = { revision, authRef: credentialRef(a.id, revision) }
    expect(await kernel.connections.update(a.id, patch)).toEqual(a)
    await local.set(CONNECTIONS_KEY, [
      { ...a, ...patch, id: 'other' }, { ...a, ...patch, revision: crypto.randomUUID() },
    ])
    expect(await kernel.connections.inspect()).toMatchObject({ sites: [], ignored: 2 })
  })
})

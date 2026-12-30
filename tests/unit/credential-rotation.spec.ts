import { describe, expect, it, vi } from 'vitest'
import { ConsoleKernel } from '@/core/kernel'
import { CONNECTIONS_KEY, credentialRef } from '@/core/connections/registry'
import { handleRpc } from '@/core/messaging/handlers'
import { createWebextPermissions, requestExactOrigin } from '@/core/security/permissions'
import { CLEANUP_PREFIX } from '@/core/security/secret-vault'
import { memoryStorage } from '@/core/security/storage'
import { createTestKernel } from '../helpers/kernel'
import { ALPHA_ORIGIN, BETA_ORIGIN } from '../mocks/fixtures'

const site = { name: 'Alpha', baseUrl: ALPHA_ORIGIN, authMode: 'jwt' as const, secret: 'synthetic-alpha' }
const origin = ALPHA_ORIGIN + '/'
const replacement = 'synthetic-beta'

async function cleanupFixture(failures = 1) {
  const { kernel, local, session } = createTestKernel()
  const primary = await kernel.addConnection(site)
  const other = await kernel.addConnection({ ...site, baseUrl: BETA_ORIGIN, secret: replacement })
  const key = CLEANUP_PREFIX + primary.id
  const oldPlain = 'vault:plain:' + primary.authRef
  const remove = local.remove.bind(local)
  const fault = vi.spyOn(local, 'remove').mockImplementation(async name => {
    if (name === oldPlain && failures-- > 0) throw new Error('synthetic-private-storage-error')
    return remove(name)
  })
  const protect = () => handleRpc(kernel, {
    id: 'protect', method: 'secrets.setPassword', payload: { connectionId: primary.id, password: 'synthetic-passphrase' },
  })
  const restart = () => new ConsoleKernel({ local, session, permissions: kernel.permissions, http: kernel.http })
  const remainingKeys = async () => [...await local.keys!(), ...await session.keys!()].filter(k => k.includes(primary.id))
  return { kernel, session, local, primary, other, key, oldPlain, fault, protect, restart, remainingKeys }
}

const pending = { ok: false, error: { code: 'CREDENTIAL_CLEANUP_PENDING' } }

describe('credential cleanup after publication', () => {
  it('treats a resolved removal that leaves plaintext behind as incomplete', async () => {
    const { kernel, local, primary, oldPlain, protect, fault } = await cleanupFixture(0)
    fault.mockRestore()
    const remove = local.remove.bind(local)
    const noOp = vi.spyOn(local, 'remove').mockImplementation(async key => {
      if (key !== oldPlain) await remove(key)
    })
    expect(await protect()).toMatchObject(pending)
    expect(await local.get(oldPlain)).toBe(site.secret)
    expect(await kernel.vault.pendingCleanupIds()).toEqual([primary.id])
    noOp.mockRestore()
    await kernel.retryCleanup()
    expect(await local.get(oldPlain)).toBeUndefined()
  })

  it('records both references before publication and protects the original on an interrupted switch', async () => {
    const { kernel, primary, local, restart, key } = await cleanupFixture(0)
    const staged = credentialRef(primary.id, crypto.randomUUID())
    await kernel.vault.prepareCleanup(primary.id, [primary.authRef, staged])
    await kernel.vault.put(staged, replacement, true)
    const recovered = restart()
    await vi.waitFor(async () => expect(await local.get(key)).toBeUndefined())
    expect(await recovered.vault.revealForRequest(staged)).toBeNull()
    expect(await recovered.vault.revealForRequest(primary.authRef)).toBe(site.secret)
  })

  it('retains the current reference when deleting an ordinary site fails and reclaims it on retry', async () => {
    const { kernel, primary, local, key, remainingKeys } = await cleanupFixture()
    await expect(kernel.removeConnection(primary.id)).rejects.toMatchObject(pending.error)
    expect(await kernel.connections.get(primary.id)).toBeUndefined()
    expect(await local.get(key)).toEqual([primary.authRef])
    await kernel.retryCleanup()
    expect(await remainingKeys()).toEqual([])
  })

  it('reports an incomplete password change, then retires every version on immediate deletion before restart', async () => {
    const { kernel, local, primary, other, key, oldPlain, protect, restart, remainingKeys } = await cleanupFixture()
    const result = await protect()
    expect(result).toMatchObject(pending)
    expect(JSON.stringify(result)).not.toMatch(/synthetic-|conn:/)
    const active = (await kernel.connections.get(primary.id))!
    expect(active.lockSecrets).toBe(true)
    expect(active.authRef).not.toBe(primary.authRef)
    expect(await local.get(key)).toEqual([primary.authRef, active.authRef])
    expect(await local.get(oldPlain)).toBe(site.secret)
    expect(await handleRpc(kernel, {
      id: 'status', method: 'secrets.status', payload: { connectionId: primary.id },
    })).toMatchObject({ ok: true, data: { encrypted: false, cleanupPending: true } })
    expect(await handleRpc(kernel, { id: 'delete', method: 'connections.remove', payload: { id: primary.id } }))
      .toMatchObject({ ok: true })
    expect(await remainingKeys()).toEqual([])
    const recovered = restart()
    expect(await recovered.connections.list()).toEqual([other])
    expect(await recovered.vault.revealForRequest(other.authRef)).toBe(replacement)
    expect(await remainingKeys()).toEqual([])
  })

  it('retains a cleanup record after deletion fails and finishes on startup with an empty registry', async () => {
    const { kernel, local, primary, other, key, oldPlain, fault, protect, restart, remainingKeys } = await cleanupFixture(Infinity)
    await kernel.removeConnection(other.id)
    await kernel.vault.put('conn:unrelated', 'synthetic-unknown', true)
    expect(await protect()).toMatchObject(pending)
    expect(await handleRpc(kernel, { id: 'delete', method: 'connections.remove', payload: { id: primary.id } }))
      .toMatchObject(pending)
    expect(await kernel.connections.list()).toEqual([])
    expect(await local.get(key)).toContain(primary.authRef)
    expect(await local.get(oldPlain)).toBe(site.secret)
    await expect(kernel.retryCleanup()).rejects.toMatchObject(pending.error)
    fault.mockRestore()
    const recovered = restart()
    await vi.waitFor(async () => expect(await remainingKeys()).toEqual([]))
    expect(await recovered.vault.revealForRequest('conn:unrelated')).toBe('synthetic-unknown')
    expect(await recovered.vault.pendingCleanupIds()).toEqual([])
  })

  it.each(['manual', 'restart'])('completes %s cleanup without deleting the active encrypted version', async mode => {
    const { kernel, primary, other, protect, restart, local, oldPlain } = await cleanupFixture()
    expect(await protect()).toMatchObject(pending)
    const active = (await kernel.connections.get(primary.id))!
    const recovered = mode === 'manual' ? kernel : restart()
    if (mode === 'manual') {
      expect(await handleRpc(kernel, { id: 'retry', method: 'secrets.retryCleanup' })).toMatchObject({ ok: true })
    }
    await vi.waitFor(async () => expect(await recovered.vault.pendingCleanupIds()).toEqual([]))
    expect(await local.get(oldPlain)).toBeUndefined()
    expect(await recovered.connections.get(primary.id)).toEqual(active)
    await recovered.vault.lock()
    expect(await recovered.vault.getUiStatus(active.authRef)).toEqual({ status: 'locked', persistEnabled: true, encrypted: true })
    expect(await recovered.vault.unlock('synthetic-passphrase')).toBe(true)
    expect(await recovered.vault.revealForRequest(active.authRef)).toBe(site.secret)
    expect(await recovered.vault.revealForRequest(other.authRef)).toBe(replacement)
  })

  it('does not publish or delete the current credentials when recording cleanup fails', async () => {
    const { kernel, local, primary, key, protect, oldPlain } = await cleanupFixture(0)
    const set = local.set.bind(local)
    vi.spyOn(local, 'set').mockImplementation(async (name, value) => {
      if (name === key) throw new Error('Storage full')
      await set(name, value)
    })
    expect(await protect()).toMatchObject({ ok: false })
    await expect(kernel.removeConnection(primary.id)).rejects.toThrow('Storage full')
    expect(await kernel.connections.get(primary.id)).toEqual(primary)
    expect(await local.get(oldPlain)).toBe(site.secret)
    expect(await kernel.vault.revealForRequest(primary.authRef)).toBe(site.secret)
  })

  it('rolls back a failed publication and keeps a failed stage removal retryable', async () => {
    const { kernel, local, session, primary, key, restart } = await cleanupFixture(0)
    const set = local.set.bind(local)
    const save = vi.spyOn(local, 'set').mockImplementation(async (name, value) => {
      if (name === CONNECTIONS_KEY) throw new Error('Registry unavailable')
      await set(name, value)
    })
    const remove = vi.spyOn(session, 'remove').mockRejectedValueOnce(new Error('Session busy'))
    await expect(kernel.putSecret(primary.id, replacement, origin)).rejects.toMatchObject(pending.error)
    expect(await kernel.connections.get(primary.id)).toEqual(primary)
    const refs = await local.get(key) as string[]
    expect(refs).toHaveLength(2)
    expect(await kernel.vault.revealForRequest(refs[1])).toBe(replacement)
    save.mockRestore()
    remove.mockRestore()
    const recovered = restart()
    await vi.waitFor(async () => expect(await local.get(key)).toBeUndefined())
    expect(await recovered.vault.revealForRequest(refs[1])).toBeNull()
    expect(await recovered.vault.revealForRequest(primary.authRef)).toBe(site.secret)
  })

  it('never treats a malformed or cross-site cleanup record as authority to delete credentials', async () => {
    const { kernel, local, primary, other, key, restart } = await cleanupFixture(0)
    const forged = [primary.authRef, other.authRef, 'conn:unrelated']
    await local.set(key, forged)
    await kernel.vault.put('conn:unrelated', 'synthetic-unknown', true)
    const recovered = restart()
    await expect(recovered.retryCleanup()).rejects.toMatchObject(pending.error)
    expect(await local.get(key)).toEqual(forged)
    expect(await recovered.vault.revealForRequest(primary.authRef)).toBe(site.secret)
    expect(await recovered.vault.revealForRequest(other.authRef)).toBe(replacement)
    expect(await recovered.vault.revealForRequest('conn:unrelated')).toBe('synthetic-unknown')
  })
})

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

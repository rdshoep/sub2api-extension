import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useUiStore } from '@/stores/ui'
import { createDirectTransport, setRpcTransport } from '@/core/messaging/client'
import { handleRpc } from '@/core/messaging/handlers'
import type { RpcResponse } from '@/core/messaging/protocol'
import AccountsView from '@/views/AccountsView.vue'
import UsersView from '@/views/UsersView.vue'
import OverviewView from '@/views/OverviewView.vue'
import InstancesView from '@/views/InstancesView.vue'
import { createTestKernel } from '../helpers/kernel'
import { ALPHA_ORIGIN, BETA_ORIGIN } from '../mocks/fixtures'

async function refresh(vm: object) {
  if (!('load' in vm) || typeof vm.load !== 'function') throw new Error('Missing panel refresh')
  await vm.load()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('popup refresh ordering', () => {
  it('shows an incomplete password change and retries cleanup without asking for the password again', async () => {
    const { kernel, local } = createTestKernel()
    const added = await kernel.addConnection({ name: 'Alpha', baseUrl: ALPHA_ORIGIN, authMode: 'jwt', secret: 'synthetic' })
    const remove = local.remove.bind(local)
    let fail = true
    vi.spyOn(local, 'remove').mockImplementation(async key => {
      if (fail && key === 'vault:plain:' + added.authRef) {
        fail = false
        throw new Error('synthetic-storage-details')
      }
      return remove(key)
    })
    setRpcTransport(req => handleRpc(kernel, req))
    const view = mount(InstancesView)
    await refresh(view.vm)
    await view.get('[data-testid="set-password-input"]').setValue('synthetic-passphrase')
    await view.get('[data-testid="set-password"]').trigger('click')
    await vi.waitFor(() => expect(view.find('[data-testid="retry-cleanup"]').exists()).toBe(true))
    expect(view.get('[data-testid="cleanup-warning"]').text()).toMatch(/明文|plaintext/)
    expect(view.text()).not.toContain('synthetic')
    expect(view.find('[data-testid="clear-password"]').exists()).toBe(false)
    expect(view.find('[data-testid="set-password-input"]').exists()).toBe(false)
    await view.get('[data-testid="retry-cleanup"]').trigger('click')
    await flushPromises()
    expect(view.find('[data-testid="cleanup-warning"]').exists()).toBe(false)
    expect(view.find('[data-testid="clear-password"]').exists()).toBe(true)
    expect(await local.get('vault:plain:' + added.authRef)).toBeUndefined()
    view.unmount()
  })

  it('ignores late account responses, persists alert limits and sorts urgent windows', async () => {
    const ui = useUiStore()
    ui.setConnection('alpha')
    const first = deferred<RpcResponse>()
    const second = deferred<RpcResponse>()
    const start = deferred<void>()
    const requests: string[] = []
    setRpcTransport(async req => {
      const { connectionId, cacheOnly } = req.payload as { connectionId: string; cacheOnly: boolean }
      if (cacheOnly) return { id: req.id, ok: false, error: { kind: 'NO_CACHE', message: '' } }
      requests.push(connectionId)
      if (connectionId === 'alpha') {
        start.resolve()
        return first.promise
      }
      return second.promise
    })
    const view = mount(AccountsView)
    await start.promise
    void refresh(view.vm)
    ui.setConnection('beta')
    const at = Date.now()
    const item = (name: string, id: number, remainingPercent: number) => ({
      name, id, connectionId: 'beta', uid: 'beta:' + id, status: 'active', upstreamPlatform: 'openai',
      quotaWindows: [{ id: '5h', label: '5h', state: 'healthy', updatedAt: new Date(at).toISOString(),
        resetAt: new Date(at + 3600_000).toISOString(), remainingPercent,
        previous: { at: at - 3600_000, remaining: id === 1 ? 55 : 60 } }],
    })
    second.resolve({ id: 'beta', ok: true, data: { items: [item('B1', 1, 50), item('B2', 2, 20)], failures: [] } })
    await flushPromises()
    first.resolve({ id: 'alpha', ok: true, data: { items: [item('Old', 3, 5)], failures: [] } })
    await flushPromises()
    expect(requests).toEqual(['alpha', 'beta'])
    const cards = () => view.findAll('[data-testid="account-card"]')
    expect(cards().map(c => c.get('[data-testid="account-name"]').text())).toEqual(['B1', 'B2'])
    expect(cards().map(c => c.attributes('data-alert'))).toEqual(['false', 'true'])
    await view.get('[data-testid="quota-threshold"]').setValue('55')
    expect(cards()[0].attributes('data-alert')).toBe('true')
    expect(localStorage.getItem('sub2api:threshold:v1:beta:1')).toBe('55')
    await view.get('[data-testid="quota-sort"]').setValue('urgent')
    expect(cards()[0].get('[data-testid="account-name"]').text()).toBe('B2')
    expect(cards()[0].get('[data-testid="forecast"]').text()).toContain('40.0')
    view.unmount()
  })

  it('does not publish an old range after the new overview', async () => {
    const { kernel } = createTestKernel()
    await kernel.addConnection({ name: 'Alpha', baseUrl: ALPHA_ORIGIN, authMode: 'jwt', secret: 'mock' })
    const hold = deferred<void>()
    const started = deferred<void>()
    setRpcTransport(async req => {
      const payload = req.payload as { range?: string; cacheOnly?: boolean }
      const res = await handleRpc(kernel, req)
      if (req.method === 'overview.get' && payload.range === 'today' && !payload.cacheOnly) {
        started.resolve()
        await hold.promise
      }
      return res
    })
    const view = mount(OverviewView)
    await started.promise
    useUiStore().setOverviewRange('7d')
    await refresh(view.vm)
    await flushPromises()
    const metric = () => view.get('[data-testid="metric-requests"] .sr-only').text()
    const expected = metric()
    hold.resolve()
    await flushPromises()
    expect(metric()).toBe(expected)
    expect(expected).toBe('1050')
    view.unmount()
  })

  it('clears an open user and ignores late user details on site change', async () => {
    const { kernel } = createTestKernel()
    const alpha = await kernel.addConnection({ name: 'Alpha', baseUrl: ALPHA_ORIGIN, authMode: 'jwt', secret: 'mock' })
    useUiStore().setConnection(alpha.id)
    const hold = deferred<void>()
    const started = deferred<void>()
    setRpcTransport(async req => {
      if (req.method === 'users.get') {
        started.resolve()
        await hold.promise
      }
      return handleRpc(kernel, req)
    })
    const view = mount(UsersView)
    await refresh(view.vm)
    await view.get('[data-testid="user-row"]').trigger('click')
    await started.promise
    useUiStore().setConnection('beta')
    await refresh(view.vm)
    hold.resolve()
    await flushPromises()
    expect(view.find('[data-testid="user-row"]').exists()).toBe(false)
    expect(view.find('[data-testid="user-detail"]').exists()).toBe(false)
    view.unmount()
  })

  it('handles connection changes from options once and removes the listener on close', async () => {
    const { kernel } = createTestKernel()
    const listeners = new Set<(changes: object, area: string) => void>()
    vi.stubGlobal('chrome', { storage: { onChanged: {
      addListener: (fn: (changes: object, area: string) => void) => listeners.add(fn),
      removeListener: (fn: (changes: object, area: string) => void) => listeners.delete(fn),
    } } })
    const send = vi.fn(createDirectTransport(req => handleRpc(kernel, req)))
    setRpcTransport(send)
    const view = mount(InstancesView)
    await flushPromises()
    expect(listeners.size).toBe(1)
    const added = await kernel.connections.add({ name: 'Beta', baseUrl: BETA_ORIGIN, authMode: 'jwt' })
    send.mockClear()
    for (const fn of listeners) fn({ 'query-cache:v2:users': {} }, 'local')
    expect(send).not.toHaveBeenCalled()
    for (const fn of listeners) fn({ 'connections:v1': {} }, 'local')
    await flushPromises()
    expect(view.get('[data-testid="connection-card"]').text()).toContain(added.name)
    expect(send.mock.calls.filter(([req]) => req.method === 'connections.list')).toHaveLength(1)
    view.unmount()
    expect(listeners.size).toBe(0)
  })
})

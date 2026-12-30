import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import PortablePanel from '@/components/PortablePanel.vue'
import { setRpcTransport } from '@/core/messaging/client'
import { handleRpc } from '@/core/messaging/handlers'
import { encodeSnapshot } from '@/domain/portable'
import { createTestKernel } from '../helpers/kernel'
import { ALPHA_ORIGIN, BETA_ORIGIN } from '../mocks/fixtures'

const snapshot = {
  version: 1 as const,
  sites: [ALPHA_ORIGIN, BETA_ORIGIN].map(origin => ({ origin, authMode: 'jwt' as const, usage: null })),
}

async function setup() {
  const { kernel } = createTestKernel()
  const alpha = await kernel.connections.add({ name: 'Alpha', baseUrl: ALPHA_ORIGIN, authMode: 'jwt' })
  const connections = await kernel.connections.list()
  const get = vi.spyOn(kernel.http, 'request')
  setRpcTransport(req => handleRpc(kernel, req))
  const view = mount(PortablePanel, {
    props: { connections, statuses: { [alpha.id]: { status: 'missing' } } },
  })
  const select = async (text: string) => {
    const input = view.get('[data-testid="snapshot-file"]')
    Object.defineProperty(input.element, 'files', { configurable: true, value: [new File([text], 'test.csv')] })
    await input.trigger('change')
    await flushPromises()
  }
  return { kernel, get, view, select }
}

describe('offline panel', () => {
  it('blocks an import that would take the registry over the combined site limit', async () => {
    const { view, kernel, select } = await setup()
    const sites = Array.from({ length: 1000 }, (_, index) => ({
      ...snapshot.sites[0], origin: 'https://site-' + index + '.test',
    }))
    await select(encodeSnapshot({ version: 1, sites }, 'csv'))
    expect(view.get('[role="alert"]').text()).toContain('1000')
    const confirm = view.get('[data-testid="confirm-import"]')
    expect(confirm.attributes('disabled')).toBeDefined()
    await confirm.trigger('click')
    expect(await kernel.connections.list()).toHaveLength(1)
    view.unmount()
  })

  it('previews a CSV and requires confirmation before adding a site', async () => {
    const { view, get, kernel, select } = await setup()
    await view.get('[data-testid="diagnose"]').trigger('click')
    await flushPromises()
    expect(view.get('[data-testid="diagnostics"]').text()).toContain(ALPHA_ORIGIN)
    await select(encodeSnapshot(snapshot, 'csv'))
    expect(view.get('[data-testid="snapshot-preview"]').text()).toContain(BETA_ORIGIN)
    expect(view.get('[data-testid="snapshot-preview"]').text()).not.toContain(ALPHA_ORIGIN)
    expect(await kernel.connections.list()).toHaveLength(1)
    await view.get('[data-testid="confirm-import"]').trigger('click')
    await flushPromises()
    expect(view.emitted('updated')).toHaveLength(1)
    expect(await kernel.connections.list()).toHaveLength(2)
    expect(get).not.toHaveBeenCalled()
    view.unmount()
  })

  it('discards the prior preview on a bad selection and never echoes its content', async () => {
    const { view, select, kernel } = await setup()
    await select(encodeSnapshot(snapshot, 'json'))
    expect(view.find('[data-testid="confirm-import"]').exists()).toBe(true)
    await select('{"version":1,"secret":"unknown-private-text"}')
    expect(view.find('[role="alert"]').exists()).toBe(true)
    expect(view.text()).not.toContain('unknown-private-text')
    expect(view.find('[data-testid="confirm-import"]').exists()).toBe(false)
    expect(await kernel.connections.list()).toHaveLength(1)
    view.unmount()
  })
})

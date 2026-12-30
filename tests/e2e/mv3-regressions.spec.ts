import { expect, test as base, chromium, type Page, type Worker } from '@playwright/test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { createMockFetch } from '../mocks/mock-fetch'
import { ALPHA_ORIGIN, envelope } from '../mocks/fixtures'
import type { RpcMethod, RpcResponse, RpcResults } from '../../src/core/messaging/protocol'

function mockApi() {
  const respond = createMockFetch()
  const state = {
    posts: 0, reads: 0, batches: 0, hold: Promise.resolve(), failSearch: false,
    usage: { updated_at: new Date(Date.now() - 10_000).toISOString(), five_hour: { utilization: 92 as number | null } },
  }
  const server = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*')
    response.setHeader('Access-Control-Allow-Headers', '*')
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    if (request.method === 'OPTIONS') return response.writeHead(204).end()
    const url = new URL(request.url!, ALPHA_ORIGIN)
    const path = url.pathname
    response.setHeader('Content-Type', 'application/json')
    if (path.endsWith('/accounts/usage/batch')) {
      state.batches++
      return response.end(JSON.stringify(envelope({ usage: { 1: state.usage }, errors: {} })))
    }
    if (path.endsWith('/users/10')) {
      state.reads++
      await state.hold
    }
    if (path.endsWith('/users/10/balance') && request.method === 'POST') state.posts++
    if (state.failSearch && url.searchParams.has('search')) return response.writeHead(400).end('{}')
    let body = ''
    for await (const chunk of request) body += chunk
    const result = await respond(url, { method: request.method, body })
    response.writeHead(result.status).end(await result.text())
  })
  return { state, server }
}

type Extension = {
  page: Page
  worker: Worker
  origin: string
  open: (view: 'popup' | 'options') => Promise<void>
  state: ReturnType<typeof mockApi>['state']
}

const test = base.extend<{ extension: Extension }>({
  extension: async ({ channel }, use) => {
    const context = await chromium.launchPersistentContext('', {
      channel: channel || 'chromium',
      ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--enable-unsafe-extension-debugging', '--disable-background-networking'],
    })
    const { server, state } = mockApi()
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing loopback address')
      const origin = 'http://127.0.0.1:' + address.port
      const cdp = await context.browser()!.newBrowserCDPSession()
      const { id } = await cdp.send('Extensions.loadUnpacked', { path: resolve('.output/chrome-mv3') })
      const baseUrl = 'chrome-extension://' + id + '/'
      const worker = context.serviceWorkers().find(w => w.url().startsWith(baseUrl))
        ?? await context.waitForEvent('serviceworker', w => w.url().startsWith(baseUrl))
      await expect.poll(() => worker.evaluate(() =>
        typeof browser !== 'undefined' && Boolean(browser.runtime?.id && browser.permissions?.contains),
      )).toBe(true)
      await worker.evaluate(() => {
        Object.defineProperty(browser.permissions, 'contains', {
          value: async ({ origins }: { origins: string[] }) => {
            const { granted } = await browser.storage.session.get('granted')
            return origins.length === 1 && origins[0] === granted
          },
        })
      })
      const page = context.pages()[0]
      const open = async (view: 'popup' | 'options') => {
        await page.goto(baseUrl + view + '.html')
        await expect(page.getByTestId('add-instance')).toBeVisible()
        await page.evaluate(() => {
          const root = document.documentElement
          Object.defineProperty(browser.permissions, 'request', {
            value: async ({ origins }: { origins: string[] }) => {
              root.dataset.requested = JSON.stringify(origins)
              root.dataset.gesture = String(navigator.userActivation.isActive && window.event?.type === 'click')
              const { granted } = await browser.storage.session.get('granted')
              if (granted === origins[0]) return true
              if (root.dataset.allow !== 'yes') return false
              await browser.storage.session.set({ granted: origins[0] })
              return true
            },
          })
        })
      }
      await use({ page, worker, origin, open, state })
    } finally {
      server.closeAllConnections()
      server.close()
      await context.close()
    }
  },
})

async function rpc<M extends RpcMethod>(page: Page, method: M, payload: object = {}) {
  return page.evaluate(request => browser.runtime.sendMessage(request), { id: method, method, payload }) as Promise<RpcResponse<RpcResults[M]>>
}

async function data<M extends RpcMethod>(page: Page, method: M, payload: object = {}) {
  const result = await rpc(page, method, payload)
  if (!result.ok) throw new Error(result.error.kind)
  return result.data
}

async function importSite({ page, open, origin }: Extension, view: 'popup' | 'options') {
  await open(view)
  await page.getByTestId('portable-panel').locator('summary').click()
  const snapshot = { version: 1, sites: [{ origin, authMode: 'admin-api-key', usage: null }] }
  await page.getByTestId('snapshot-file').setInputFiles({
    name: 'sample.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(snapshot)),
  })
  await page.getByTestId('confirm-import').click()
  await expect(page.getByTestId('vault-status')).toContainText('missing')
  await expect(page.locator('html')).not.toHaveAttribute('data-requested')
  return (await data(page, 'connections.list'))[0]
}

async function save(page: Page) {
  await page.locator('html').evaluate(root => { root.dataset.allow = 'yes' })
  await page.getByTestId('reenter-secret').fill('synthetic-first')
  await page.getByTestId('reenter-submit').click()
  await expect(page.getByTestId('vault-status')).toContainText('available')
}

for (const view of ['popup', 'options'] as const) {
  test(view + ' requests only the imported host in the save gesture and handles denial and existing access', async ({ extension }) => {
    const { page, origin } = extension
    const { id } = await importSite(extension, view)
    await page.getByTestId('reenter-secret').fill('synthetic-denied')
    await page.getByTestId('reenter-submit').click()
    await expect(page.locator('html')).toHaveAttribute('data-gesture', 'true')
    await expect(page.locator('html')).toHaveAttribute('data-requested', JSON.stringify([origin + '/']))
    await expect(page.getByTestId('add-instance')).toContainText(/未获得|denied/)
    expect(await data(page, 'secrets.status', { connectionId: id })).toMatchObject({ status: 'missing' })
    expect((await data(page, 'connections.list'))[0].revision).toBeUndefined()
    await save(page)
    expect((await data(page, 'accounts.list', { connectionId: id })).items).toHaveLength(2)
    await data(page, 'secrets.lock')
    await extension.open(view)
    await page.getByTestId('reenter-secret').fill('synthetic-again')
    await page.getByTestId('reenter-submit').click()
    await expect(page.getByTestId('vault-status')).toContainText('available')
  })
}

async function stopWorker(page: Page, worker: Worker) {
  const session = await page.context().newCDPSession(page)
  let versionId = ''
  const stopped = new Promise<void>(resolve => {
    session.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      for (const version of versions) {
        if (version.scriptURL !== worker.url()) continue
        versionId = version.versionId
        if (version.runningStatus === 'stopped') resolve()
      }
    })
  })
  await session.send('ServiceWorker.enable')
  await expect.poll(() => versionId).not.toBe('')
  await session.send('ServiceWorker.stopWorker', { versionId })
  await stopped
  await session.detach()
}

async function failPlaintextRemoval({ page, worker, origin, open }: Extension, persistent: boolean) {
  await open('options')
  await worker.evaluate(() => {
    Object.defineProperty(browser.permissions, 'request', { value: async () => true })
  })
  const site = await data(page, 'connections.add', {
    name: 'Local synthetic site', baseUrl: origin, authMode: 'jwt', secret: 'synthetic-only', persistSecrets: true,
  })
  const oldKey = 'vault:plain:' + site.authRef
  await worker.evaluate(({ oldKey, persistent }) => {
    const area = browser.storage.local
    const remove = area.remove.bind(area)
    let failed = false
    Object.defineProperty(area, 'remove', {
      value: (name: string) => {
        if (name === oldKey && (persistent || !failed)) {
          failed = true
          return Promise.reject(new Error('synthetic-private-storage-error'))
        }
        return remove(name)
      },
    })
  }, { oldKey, persistent })
  const change = await rpc(page, 'secrets.setPassword', { connectionId: site.id, password: 'synthetic-passphrase' })
  expect(change).toMatchObject({ ok: false, error: { code: 'CREDENTIAL_CLEANUP_PENDING' } })
  await expect(page.getByTestId('cleanup-warning')).toContainText(/明文|plaintext/)
  await expect(page.getByTestId('vault-status')).toContainText(/清理未完成|Cleanup incomplete/)
  await expect(page.getByTestId('clear-password')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText('synthetic-private-storage-error')
  expect(await data(page, 'secrets.status', { connectionId: site.id })).toMatchObject({ cleanupPending: true, encrypted: false })
  return site
}

async function siteKeys(page: Page, id: string) {
  return page.evaluate(async id => {
    const keys = await Promise.all([browser.storage.local, browser.storage.session].map(area =>
      (area as unknown as { getKeys(): Promise<string[]> }).getKeys()))
    return keys.flat().filter(key => key.includes(id))
  }, id)
}

test('an incomplete password change warns until manual cleanup retires the old plaintext', async ({ extension }) => {
  const { page } = extension
  const site = await failPlaintextRemoval(extension, false)
  const oldKey = 'vault:plain:' + site.authRef
  expect(await siteKeys(page, site.id)).toContain(oldKey)
  await page.getByTestId('retry-cleanup').click()
  await expect(page.getByTestId('cleanup-warning')).toHaveCount(0)
  await expect(page.getByTestId('clear-password')).toBeVisible()
  expect(await data(page, 'secrets.status', { connectionId: site.id })).toMatchObject({ encrypted: true })
  expect(await siteKeys(page, site.id)).not.toContain(oldKey)
})

test('a deleted site retains a cleanup warning until a restarted worker removes its plaintext', async ({ extension }) => {
  const { page, worker } = extension
  const site = await failPlaintextRemoval(extension, true)
  await page.getByTestId('delete-connection').click()
  await expect(page.getByTestId('connection-card')).toHaveCount(0)
  await expect(page.getByTestId('cleanup-warning')).toBeVisible()
  expect(await data(page, 'connections.list')).toEqual([])
  expect(await siteKeys(page, site.id)).toContain('vault:plain:' + site.authRef)
  await stopWorker(page, worker)
  expect(await data(page, 'connections.list')).toEqual([])
  await expect.poll(() => siteKeys(page, site.id)).toEqual([])
  await expect(page.getByTestId('cleanup-warning')).toHaveCount(0)
})

test('a failed publication retains the old account across a real service worker restart', async ({ extension }) => {
  const { page, worker, origin } = extension
  const { id } = await importSite(extension, 'options')
  await save(page)
  const active = (await data(page, 'connections.list'))[0]
  expect(active.revision).toBeTruthy()
  const cached = await data(page, 'accounts.list', { connectionId: id })
  expect(cached.items).toHaveLength(2)
  await worker.evaluate(() => {
    const area = browser.storage.local
    const set = area.set.bind(area)
    Object.defineProperty(area, 'set', {
      value: (items: Record<string, unknown>) => Object.hasOwn(items, 'connections:v1')
        ? Promise.reject(new Error('Synthetic registry failure')) : set(items),
    })
  })
  expect(await rpc(page, 'secrets.put', {
    connectionId: id, secret: 'synthetic-second', hostPermissionOrigin: origin + '/',
  })).toMatchObject({ ok: false, error: { message: 'Synthetic registry failure' } })
  await stopWorker(page, worker)
  expect(await data(page, 'connections.list')).toEqual([active])
  expect(await data(page, 'secrets.status', { connectionId: id })).toMatchObject({ status: 'available' })
  expect(await data(page, 'accounts.list', { connectionId: id, cacheOnly: true })).toEqual(cached)
  const refs = await page.evaluate(async () => {
    const area = browser.storage.session as unknown as { getKeys(): Promise<string[]> }
    return (await area.getKeys()).filter(key => key.startsWith('vault:session:'))
  })
  expect(refs).toEqual(['vault:session:' + active.authRef])
  const originalActive = await page.evaluate(async key => {
    const entry = await browser.storage.session.get(key)
    return entry[key] === 'synthetic-first'
  }, 'vault:session:' + active.authRef)
  expect(originalActive).toBe(true)
})

test('stale and unknown samples preserve the displayed and cached alert until replenishment', async ({ extension }) => {
  const { page, state } = extension
  const { id } = await importSite(extension, 'popup')
  await save(page)
  await page.getByTestId('nav-accounts').click()
  const alert = page.getByTestId('alert-count')
  await expect(alert).toContainText('1')
  const initial = state.usage.updated_at
  for (const utilization of [30, null]) {
    const count = state.batches
    state.usage = { updated_at: new Date(Date.now() - 1_200_000).toISOString(), five_hour: { utilization } }
    await page.getByTestId('refresh-panel').click()
    await expect.poll(() => state.batches).toBeGreaterThan(count)
    await expect(page.getByTestId('refresh-account').first()).toBeEnabled()
    await expect(alert).toContainText('1')
    await expect(page.getByTestId('account-card').first()).toContainText('8%')
    const cached = await data(page, 'accounts.list', { connectionId: id, cacheOnly: true })
    expect(cached.items[0].quotaWindows[0]).toMatchObject({ updatedAt: initial, remainingPercent: 8 })
  }
  state.usage = { updated_at: new Date().toISOString(), five_hour: { utilization: 10 } }
  await page.getByTestId('refresh-panel').click()
  await expect(alert).toContainText('0')
  await expect(page.getByTestId('account-card').first()).toContainText('90%')
})

test('double confirmation and a competing RPC during pre-read send a single balance POST', async ({ extension }) => {
  const { page, state } = extension
  const { id } = await importSite(extension, 'popup')
  await save(page)
  await data(page, 'connections.test', { id })
  await data(page, 'connections.update', { id, patch: { readOnly: false } })
  await page.getByRole('tab', { name: extension.origin }).click()
  await page.getByTestId('nav-users').click()
  await page.getByTestId('user-row').click()
  await page.getByTestId('adjust-balance').click()
  await page.locator('select').filter({ has: page.locator('option[value=add]') }).selectOption('add')
  await page.getByTestId('balance-amount').fill('5')
  await page.getByTestId('reason-input').fill('synthetic')
  let release!: () => void
  state.hold = new Promise<void>(resolve => { release = resolve })
  const count = state.reads
  const submit = page.getByTestId('confirm-submit')
  try {
    await submit.evaluate(button => {
      if (!(button instanceof HTMLButtonElement)) throw new Error('Expected submit button')
      button.click()
      button.click()
    })
    await expect(submit).toBeDisabled()
    await expect.poll(() => state.reads).toBe(count + 1)
    expect(await rpc(page, 'users.adjustBalance', {
      connectionId: id, userId: 10, operation: 'add', amount: 5, reason: 'synthetic',
    })).toMatchObject({ ok: false, error: { code: 'IN_FLIGHT' } })
    expect(state.reads).toBe(count + 1)
  } finally {
    release()
  }
  await expect(page.getByTestId('user-detail')).toContainText('17.50')
  expect(state.posts).toBe(1)
  expect(await data(page, 'audit.list')).toMatchObject([{ result: 'success', before: { balance: 12.5 }, after: { balance: 17.5 } }])
  state.failSearch = true
  await page.getByTestId('user-search').fill('missing')
  await expect(page.getByTestId('user-row')).toHaveCount(0)
  await page.getByTestId('user-search').dispatchEvent('change')
  await expect(page.getByTestId('partial-failure')).toBeVisible()
  await expect(page.getByTestId('user-row')).toHaveCount(0)
})

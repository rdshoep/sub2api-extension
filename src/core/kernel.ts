import { ConnectionRegistry, credentialRef, type AddConnectionInput } from '@/core/connections/registry'
import { TypedHttpClient, type AuthSecret } from '@/core/http/client'
import { HttpClientError } from '@/core/http/client'
import { normalizeBaseUrl } from '@/core/http/base-url'
import { AuditLog } from '@/core/security/audit'
import { requestExactOrigin, type PermissionsApi } from '@/core/security/permissions'
import { cleanupPendingError, SecretVault } from '@/core/security/secret-vault'
import { assertWritesAllowed, buildConfirmation, withDoubleSubmitGuard } from '@/core/security/write-guard'
import type { KeyValueStorage } from '@/core/security/storage'
import { validAccounts, validErrors, validOverview, validUsers } from '@/core/query-cache/validate'
import { withHistory } from '@/domain/forecast'
import { isUsage, makeSnapshot } from '@/domain/portable'
import type { AccountListQuery, AdapterContext } from '@/core/adapters/types'
import type { UsageSummary, TodaySnapshot } from '@/domain/models'
import type { InstanceResult } from '@/domain/aggregate'
import { QueryCache } from '@/core/query-cache/cache'
import { PersistentCache } from '@/core/query-cache/persistent'
import { Sub2ApiAdapter, mergeAccountUsage } from '@/providers/sub2api/adapter'
import { aggregateQuotaWindows, aggregateTodaySnapshots, allSettledMap } from '@/domain/aggregate'
import { ALL_INSTANCES_ID, type NormalizedUser, type PlatformConnection, type QuotaWindow } from '@/domain/models'
import type { AddConnectionPayload, OverviewResult } from './messaging/protocol'
import type { OverviewRange } from '@/domain/range'

export interface KernelDeps {
  local: KeyValueStorage
  session: KeyValueStorage
  permissions: PermissionsApi
  http?: TypedHttpClient
  openTab?: (url: string) => void
}

function failuresOf(pack: InstanceResult<unknown>[]) {
  return pack.filter(r => !r.ok).map(r => ({
    connectionId: r.connectionId, connectionName: r.connectionName, message: r.error?.message || 'Failed',
  }))
}

export class ConsoleKernel {
  readonly connections: ConnectionRegistry
  readonly vault: SecretVault
  readonly audit: AuditLog
  readonly cache = new QueryCache()
  readonly persist: PersistentCache
  readonly adapter: Sub2ApiAdapter
  readonly permissions: PermissionsApi
  readonly http: TypedHttpClient
  private readonly recovery: Promise<void>

  constructor(deps: KernelDeps) {
    this.connections = new ConnectionRegistry(deps.local)
    this.vault = new SecretVault({ session: deps.session, local: deps.local })
    this.audit = new AuditLog(deps.local)
    this.persist = new PersistentCache(deps.local)
    this.http = deps.http ?? new TypedHttpClient()
    this.adapter = new Sub2ApiAdapter(this.http)
    this.permissions = deps.permissions
    this.recovery = this.connections.inspect().then(({ sites, ignored, unsupported }) => {
      if (!ignored && !unsupported) return this.vault.recover(new Map(sites.map(s => [s.id, s.authRef])))
    }).catch(() => {})
  }

  private timezone(): string {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch {
      return 'UTC'
    }
  }

  private todayDate(timeZone: string): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
      new Date(),
    )
  }

  private async authFor(connection: PlatformConnection): Promise<AuthSecret> {
    const secret = await this.vault.revealForRequest(connection.authRef)
    if (!secret) {
      throw Object.assign(new Error('Credentials are locked or missing'), { code: 'VAULT_LOCKED' })
    }
    return { mode: connection.authMode, secret }
  }

  private async ctx(connection: PlatformConnection, signal?: AbortSignal) {
    return {
      connection,
      signal,
      auth: await this.authFor(connection),
      timezone: this.timezone(),
      acceptLanguage: 'zh-CN',
    }
  }

  private async scoped(connectionId?: string): Promise<PlatformConnection[]> {
    const all = await this.connections.list()
    if (!connectionId || connectionId === ALL_INSTANCES_ID) return all
    return all.filter((c) => c.id === connectionId)
  }

  async addConnection(payload: AddConnectionPayload): Promise<PlatformConnection> {
    const urls = normalizeBaseUrl(payload.baseUrl)
    await requestExactOrigin(this.permissions, urls.hostPermissionOrigin)
    const lockSecrets = Boolean(payload.lockSecrets)
    const persistSecrets = lockSecrets || payload.persistSecrets !== false
    if (lockSecrets) await this.ensureVaultPassword(payload.vaultPassword)
    const input: AddConnectionInput = {
      name: payload.name,
      baseUrl: payload.baseUrl,
      authMode: payload.authMode,
      readOnly: payload.readOnly,
      persistSecrets,
      lockSecrets,
    }
    const connection = await this.connections.add(input)
    await this.vault.put(connection.authRef, payload.secret, persistSecrets, lockSecrets)
    return this.testConnection(connection.id)
  }

  async testConnection(id: string): Promise<PlatformConnection> {
    const connection = await this.requireConnection(id)
    return this.cache.share(this.key('probe', connection), async () => {
      try {
        const probe = await this.adapter.probeConnection(await this.ctx(connection))
        return this.connections.update(id, {
          version: probe.version,
          status: probe.status,
          capabilities: probe.capabilities,
          lastCheckedAt: new Date().toISOString(),
        }, connection)
      } catch (error) {
        const kind = error instanceof HttpClientError ? error.structured.kind : 'network'
        const status = kind === 'unauthorized' ? 'unauthorized' : 'offline'
        return this.connections.update(id, { status, lastCheckedAt: new Date().toISOString() }, connection)
      }
    })
  }

  private key(kind: string, site: PlatformConnection, scope = '') {
    return [kind, site.id, site.revision ?? 'initial', scope].join(':')
  }

  private async querySites<T>(
    sites: PlatformConnection[], kind: string, scope: string, cacheOnly: boolean,
    validate: (value: T, id: string) => boolean,
    loader: (ctx: AdapterContext, previous?: T) => Promise<T>,
    persist = true,
  ) {
    const pack = await allSettledMap(sites, async (id, signal) => {
      const site = sites.find(c => c.id === id)!
      const key = this.key(kind, site, scope)
      const read = async () => {
        if (!persist) return
        const hit = await this.persist.get<T>(key)
        return hit !== undefined && validate(hit, id) ? hit : undefined
      }
      if (cacheOnly) {
        const hit = await read()
        if (hit === undefined) throw new Error('No cache')
        return hit
      }
      return this.cache.share(key, current => {
        const load = async () => {
          const ctx = await this.ctx(site, signal)
          const fresh = await loader(ctx, await read())
          if (!validate(fresh, id)) throw new Error('Invalid site data')
          const latest = await this.connections.get(id)
          if (signal.aborted || !current() || !latest || latest.revision !== site.revision) {
            throw new Error('Refresh superseded')
          }
          return fresh
        }
        return persist ? this.persist.refresh(key, load) : load()
      })
    })
    if (cacheOnly && !pack.some(result => result.ok)) {
      throw Object.assign(new Error('NO_CACHE'), { code: 'NO_CACHE' })
    }
    return pack
  }

  private accountPack(sites: PlatformConnection[], filters: AccountListQuery, cacheOnly: boolean) {
    const { platform, status, search, group } = filters
    const filtered = Boolean(platform || status || search || group)
    const scope = filtered ? JSON.stringify([platform, status, search, group]) : ''
    return this.querySites(sites, 'accounts', scope, cacheOnly, validAccounts, async (ctx, previous) => {
      const listed = await this.adapter.listAccounts(ctx, { platform, status, search, group, pageSize: 50 })
      const usage = await this.adapter.getAccountQuotaBatch(ctx, listed.items.map(a => a.id))
      return withHistory(mergeAccountUsage(listed.items, usage), previous)
    }, !filtered)
  }

  async getOverview(connectionId?: string, range: OverviewRange = 'today', cacheOnly = false): Promise<OverviewResult> {
    const targets = await this.scoped(connectionId)
    const tz = this.timezone()
    const date = this.todayDate(tz)
    const [results, accountPack] = await Promise.all([
      this.querySites(targets, 'overview', [range, tz, date].join(':'), cacheOnly, validOverview,
        ctx => this.adapter.getTodaySnapshot(ctx, range)),
      this.accountPack(targets, {}, cacheOnly).catch(error => {
        if (error?.code === 'NO_CACHE') return []
        throw error
      }),
    ])
    const accounts = accountPack.flatMap(r => r.data ?? [])
    const aggregated = aggregateTodaySnapshots(results, tz, date)
    for (const fail of accountPack.filter(r => !r.ok)) {
      if (!aggregated.failures.some(f => f.connectionId === fail.connectionId)) {
        aggregated.failures.push({
          connectionId: fail.connectionId,
          connectionName: fail.connectionName,
          message: fail.error?.message || 'Account fetch failed',
        })
      }
    }
    return { aggregated, quota: aggregateQuotaWindows(accounts), accounts }
  }

  async exportSnapshot() {
    const sites = await this.connections.list()
    const tz = this.timezone()
    const scope = ['today', tz, this.todayDate(tz)].join(':')
    const usage = new Map<string, UsageSummary>()
    await Promise.all(sites.map(async site => {
      const hit = await this.persist.get<TodaySnapshot>(this.key('overview', site, scope))
      if (!hit || !validOverview(hit, site.id)) return
      const { date, requests, tokens, actualCost } = hit
      const summary = { date, requests, tokens, actualCost }
      if (isUsage(summary)) usage.set(site.id, summary)
    }))
    return makeSnapshot(sites, usage)
  }

  async listAccounts(connectionId?: string, filters: AccountListQuery = {}, cacheOnly = false) {
    const pack = await this.accountPack(await this.scoped(connectionId), filters, cacheOnly)
    const items = pack.flatMap(r => r.data ?? [])
    return { items, total: items.length, failures: failuresOf(pack) }
  }

  async refreshAccountQuota(connectionId: string, accountId: number, force = false): Promise<QuotaWindow[]> {
    const connection = await this.requireConnection(connectionId)
    const key = this.key('quota', connection, accountId + ':' + force)
    return this.cache.share(key, async () => {
      const windows = await this.adapter.refreshAccountQuota(await this.ctx(connection), accountId, { force })
      this.cache.invalidate(this.key('accounts', connection))
      return windows
    })
  }

  async listUsers(connectionId?: string, search = '', cacheOnly = false) {
    const pack = await this.querySites(await this.scoped(connectionId), 'users', search, cacheOnly, validUsers, async ctx => {
      const listed = await this.adapter.listUsers(ctx, { search, pageSize: 100 })
      const usage = await this.adapter.getUsersUsage(ctx, listed.items.map(u => u.id))
      return listed.items.map(user => ({ ...user, todayActualCost: usage[user.id] ?? user.todayActualCost }))
    }, !search)
    const items = pack.flatMap(r => r.data ?? [])
    return { items, total: items.length, failures: failuresOf(pack) }
  }

  async getUser(connectionId: string, userId: number): Promise<NormalizedUser> {
    const connection = await this.requireConnection(connectionId)
    return this.adapter.getUser(await this.ctx(connection), userId)
  }

  async getUserPlatformQuotas(connectionId: string, userId: number): Promise<QuotaWindow[]> {
    const connection = await this.requireConnection(connectionId)
    return this.adapter.getUserPlatformQuotas(await this.ctx(connection), userId)
  }

  async adjustUserBalance(input: {
    connectionId: string
    userId: number
    operation: 'set' | 'add' | 'subtract'
    amount: number
    reason: string
  }) {
    return withDoubleSubmitGuard(`balance:${input.connectionId}:${input.userId}`, async () => {
      const connection = await this.requireConnection(input.connectionId)
      assertWritesAllowed(connection, 'users.balance.write')
      const ctx = await this.ctx(connection)
      const before = await this.adapter.getUser(ctx, input.userId)
      buildConfirmation({
        action: 'user.balance.adjust',
        connectionId: connection.id,
        connectionName: connection.name,
        targetType: 'user',
        targetId: input.userId,
        targetLabel: before.email || before.username,
        reason: input.reason,
        before,
      })
      try {
        const written = await this.adapter.adjustUserBalance(ctx, {
          userId: input.userId,
          operation: input.operation,
          amount: input.amount,
          notes: input.reason,
        })
        const after = await this.adapter.getUser(ctx, input.userId)
        await this.audit.append({
          connectionId: connection.id,
          action: 'user.balance.adjust',
          target: `${before.email} (${input.userId})`,
          reason: input.reason,
          before: { balance: before.balance },
          after: { balance: after.balance, written: written.balance },
          result: 'success',
        }, ctx.auth.secret)
        await this.invalidate('users', connection)
        return { before, after }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Write failed'
        const unsupported = (error as { code?: string }).code === 'UNSUPPORTED' || message.toLowerCase().includes('not found')
        await this.audit.append({
          connectionId: connection.id,
          action: 'user.balance.adjust',
          target: `${before.email} (${input.userId})`,
          reason: input.reason,
          before: { balance: before.balance },
          after: { balance: before.balance },
          result: unsupported ? 'unsupported' : 'failure',
          message,
        }, ctx.auth.secret)
        throw error
      }
    })
  }

  async resetUserQuota(input: {
    connectionId: string
    userId: number
    platform: string
    window: 'daily' | 'weekly' | 'monthly'
    reason: string
  }) {
    return withDoubleSubmitGuard(`uq:${input.connectionId}:${input.userId}:${input.platform}:${input.window}`, async () => {
      const connection = await this.requireConnection(input.connectionId)
      assertWritesAllowed(connection, 'users.quota.reset')
      const ctx = await this.ctx(connection)
      const before = await this.adapter.getUserPlatformQuotas(ctx, input.userId)
      const user = await this.adapter.getUser(ctx, input.userId)
      buildConfirmation({
        action: 'user.quota.reset',
        connectionId: connection.id,
        connectionName: connection.name,
        targetType: 'user',
        targetId: input.userId,
        targetLabel: `${user.email} / ${input.platform} / ${input.window}`,
        reason: input.reason,
        before,
      })
      const after = await this.adapter.resetUserQuotaWindow(ctx, {
        userId: input.userId,
        platform: input.platform,
        window: input.window,
      })
      const verified = await this.adapter.getUserPlatformQuotas(ctx, input.userId)
      await this.audit.append({
        connectionId: connection.id,
        action: 'user.quota.reset',
        target: `${user.email} ${input.platform} ${input.window}`,
        reason: input.reason,
        before,
        after: verified,
        result: 'success',
      }, ctx.auth.secret)
      await this.invalidate('users', connection)
      return { before, after: verified.length ? verified : after }
    })
  }

  async resetAccountQuota(input: { connectionId: string; accountId: number; reason: string }) {
    return withDoubleSubmitGuard(`aq:${input.connectionId}:${input.accountId}`, async () => {
      const connection = await this.requireConnection(input.connectionId)
      assertWritesAllowed(connection, 'accounts.quota.reset')
      const ctx = await this.ctx(connection)
      const listed = await this.adapter.listAccounts(ctx, { pageSize: 100 })
      const before = listed.items.find((a) => a.id === input.accountId)
      if (!before) throw new Error('Account not found')
      const usageBefore = await this.adapter.getAccountQuotaBatch(ctx, [input.accountId])
      const beforeWithUsage = mergeAccountUsage([before], usageBefore)[0]
      buildConfirmation({
        action: 'accounts.quota.reset',
        connectionId: connection.id,
        connectionName: connection.name,
        targetType: 'account',
        targetId: input.accountId,
        targetLabel: `${beforeWithUsage.name} (#${beforeWithUsage.id})`,
        reason: input.reason,
        before: beforeWithUsage,
      })
      const written = await this.adapter.resetAccountQuota(ctx, input.accountId)
      const usageAfter = await this.adapter.getAccountQuotaBatch(ctx, [input.accountId])
      const after = mergeAccountUsage([written], usageAfter)[0]
      await this.audit.append({
        connectionId: connection.id,
        action: 'accounts.quota.reset',
        target: `${beforeWithUsage.name} (#${beforeWithUsage.id})`,
        reason: input.reason,
        before: { name: beforeWithUsage.name, id: beforeWithUsage.id, windows: beforeWithUsage.quotaWindows },
        after: { name: after.name, id: after.id, windows: after.quotaWindows },
        result: 'success',
      }, ctx.auth.secret)
      await this.invalidate('accounts', connection)
      return { before: beforeWithUsage, after }
    })
  }

  async listErrors(connectionId?: string, cacheOnly = false) {
    const pack = await this.querySites(await this.scoped(connectionId), 'errors', '', cacheOnly, validErrors,
      ctx => this.adapter.listErrors(ctx, { pageSize: 20 }))
    const items = pack.flatMap(r => r.data?.items ?? [])
    const unsupported = pack.length > 0 && pack.every(r => r.ok && r.data?.unsupported)
    return { items, total: items.length, unsupported, failures: failuresOf(pack) }
  }

  async getErrorDetail(connectionId: string, id: number, kind: 'request' | 'upstream') {
    const connection = await this.requireConnection(connectionId)
    return this.adapter.getErrorDetail(await this.ctx(connection), id, kind)
  }

  async getLinks(connectionId: string) {
    const connection = await this.requireConnection(connectionId)
    return this.adapter.getDeepLinks(connection)
  }

  private async invalidate(kind: string, connection: PlatformConnection) {
    const key = this.key(kind, connection)
    this.cache.invalidate(key)
    await this.persist.invalidate(key)
  }

  private async invalidateConnection(site: PlatformConnection) {
    await Promise.all(['accounts', 'users', 'errors', 'overview'].map(kind => this.invalidate(kind, site)))
  }

  async removeConnection(id: string) {
    return withDoubleSubmitGuard('credentials:' + id, async () => {
      const site = await this.requireConnection(id)
      await this.changeCredentials(site, [], async () => {
        await this.connections.remove(id)
        return undefined
      })
    })
  }

  async retryCleanup() {
    await this.recovery
    const ids = await this.vault.pendingCleanupIds()
    const results = await Promise.allSettled(ids.map(id => withDoubleSubmitGuard('credentials:' + id, async () => {
      const { sites, ignored, unsupported } = await this.connections.inspect()
      if (ignored || unsupported) throw cleanupPendingError()
      await this.vault.finishCleanup(id, sites.find(site => site.id === id)?.authRef)
    })))
    if (results.some(r => r.status === 'rejected')) throw cleanupPendingError()
  }

  private async changeCredentials<T extends PlatformConnection | undefined>(
    site: PlatformConnection, staged: string[], publish: () => Promise<T>,
  ): Promise<T> {
    await this.recovery
    await this.vault.prepareCleanup(site.id, [site.authRef, ...staged])
    let active: string | undefined = site.authRef
    try {
      const updated = await publish()
      active = updated?.authRef
      await this.invalidateConnection(site)
      return updated
    } finally {
      await this.vault.finishCleanup(site.id, active)
    }
  }

  private async replaceCredentials(site: PlatformConnection, secret: string, persist: boolean, locked: boolean) {
    const revision = globalThis.crypto.randomUUID()
    const staged = credentialRef(site.id, revision)
    return this.changeCredentials(site, [staged], async () => {
      await this.vault.put(staged, secret, persist, locked)
      return this.connections.activateCredentials(site, revision, persist, locked)
    })
  }

  async putSecret(connectionId: string, secret: string, hostPermissionOrigin: string): Promise<{ status: 'available' }> {
    return withDoubleSubmitGuard('credentials:' + connectionId, async () => {
      const connection = await this.requireConnection(connectionId)
      const expected = normalizeBaseUrl(connection.baseUrl).hostPermissionOrigin
      if (hostPermissionOrigin !== expected || !await this.permissions.contains([expected])) {
        throw Object.assign(new Error('Site access was not granted'), { code: 'PERMISSION_DENIED' })
      }
      const ui = await this.vault.getUiStatus(connection.authRef)
      if (ui.cleanupPending) throw cleanupPendingError()
      const lockSecrets = Boolean(connection.lockSecrets) || ui.encrypted
      if (lockSecrets && !await this.vault.hasDek()) {
        throw Object.assign(new Error('Credentials are locked'), { code: 'VAULT_LOCKED' })
      }
      await this.replaceCredentials(connection, secret, connection.persistSecrets || lockSecrets, lockSecrets)
      return { status: 'available' }
    })
  }

  async setConnectionPassword(connectionId: string, password: string): Promise<PlatformConnection> {
    return withDoubleSubmitGuard('credentials:' + connectionId, async () => {
      const connection = await this.requireConnection(connectionId)
      const secret = await this.vault.revealForRequest(connection.authRef)
      if (!secret) {
        throw Object.assign(new Error('Credentials are locked or missing'), { code: 'VAULT_LOCKED' })
      }
      await this.ensureVaultPassword(password)
      return this.replaceCredentials(connection, secret, true, true)
    })
  }

  async clearConnectionPassword(connectionId: string, password?: string): Promise<PlatformConnection> {
    return withDoubleSubmitGuard('credentials:' + connectionId, async () => {
      const connection = await this.requireConnection(connectionId)
      let secret = await this.vault.revealForRequest(connection.authRef)
      if (!secret && password) {
        const ok = await this.vault.unlock(password)
        if (!ok) throw Object.assign(new Error('Wrong vault password'), { code: 'VAULT_UNLOCK_FAILED' })
        secret = await this.vault.revealForRequest(connection.authRef)
      }
      if (!secret) {
        throw Object.assign(new Error('Credentials are locked or missing'), { code: 'VAULT_LOCKED' })
      }
      return this.replaceCredentials(connection, secret, true, false)
    })
  }

  private async ensureVaultPassword(password?: string): Promise<void> {
    if (await this.vault.hasDek()) return
    if (!password) {
      throw Object.assign(new Error('Vault password is required'), { code: 'VAULT_PASSWORD_REQUIRED' })
    }
    if (await this.vault.hasMeta()) {
      const ok = await this.vault.unlock(password)
      if (!ok) throw Object.assign(new Error('Wrong vault password'), { code: 'VAULT_UNLOCK_FAILED' })
      return
    }
    await this.vault.setupPersistPassword(password)
  }

  private async requireConnection(id: string): Promise<PlatformConnection> {
    if (id === ALL_INSTANCES_ID) {
      throw Object.assign(new Error('This action requires a single instance'), { code: 'SINGLE_INSTANCE_REQUIRED' })
    }
    const connection = await this.connections.get(id)
    if (!connection) throw new Error('Connection not found')
    return connection
  }
}

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import PortablePanel from '@/components/PortablePanel.vue'
import ConnectionHealthBadge from '@/components/ConnectionHealthBadge.vue'
import { useConnectionSync } from '@/core/messaging/connection-sync'
import { rpc } from '@/core/messaging/client'
import { normalizeBaseUrl } from '@/core/http/base-url'
import { createWebextPermissions, requestExactOrigin } from '@/core/security/permissions'
import type { PlatformConnection } from '@/domain/models'
import type { SecretStatusResult } from '@/core/messaging/protocol'
import { t } from '@/i18n'
import BusySpinner from '@/components/BusySpinner.vue'

const emit = defineEmits<{ (e: 'updated'): void; (e: 'unlock'): void }>()
const connections = ref<PlatformConnection[]>([])
const vaultStatus = ref<Record<string, SecretStatusResult>>({})
const cleanupPending = ref(false)
const cleaning = ref(false)
const reenter = reactive<Record<string, string>>({})
const saving = reactive(new Set<string>())
const permissions = createWebextPermissions()
const cardPassword = reactive<Record<string, string>>({})
const persistPassword = ref('')
const form = reactive({
  name: '',
  baseUrl: '',
  authMode: 'admin-api-key' as 'admin-api-key' | 'jwt',
  secret: '',
  readOnly: true,
  persistSecrets: true,
  lockSecrets: false,
})
const message = ref('')
const submitting = ref(false)
const testingId = ref('')

let generation = 0
async function load() {
  const current = ++generation
  const [sites, pending] = await Promise.all([rpc('connections.list'), rpc('secrets.cleanupPending')])
  const statuses = await Promise.all(sites.map(async c => [
    c.id, await rpc('secrets.status', { connectionId: c.id }),
  ] as const))
  if (current !== generation) return
  connections.value = sites
  vaultStatus.value = Object.fromEntries(statuses)
  cleanupPending.value = pending || statuses.some(([, status]) => status.cleanupPending)
}

useConnectionSync(() => { void load() })

function onPersistChange() {
  if (!form.persistSecrets) form.lockSecrets = false
}

function onLockChange() {
  if (form.lockSecrets) form.persistSecrets = true
}

async function add() {
  if (submitting.value) return
  message.value = ''
  submitting.value = true
  try {
    if (form.lockSecrets && !persistPassword.value) {
      message.value = t('instances.persistNeedPassword')
      return
    }
    await rpc('connections.add', { ...form, vaultPassword: persistPassword.value })
    form.secret = ''
    persistPassword.value = ''
    form.lockSecrets = false
    form.persistSecrets = true
    await load()
    emit('updated')
  } catch (error) {
    message.value = error instanceof Error ? error.message : 'Failed'
  } finally {
    submitting.value = false
  }
}

async function retryCleanup() {
  if (cleaning.value) return
  cleaning.value = true
  try {
    await rpc('secrets.retryCleanup')
    await load()
  } catch {
    cleanupPending.value = true
  } finally {
    cleaning.value = false
  }
}

async function credentialError(id: string, error: unknown) {
  if ((error as { code?: string })?.code === 'CREDENTIAL_CLEANUP_PENDING') {
    cardPassword[id] = ''
    reenter[id] = ''
    cleanupPending.value = true
    await load()
    emit('updated')
    return
  }
  message.value = error instanceof Error ? error.message : t('refresh.failed')
}

async function setPassword(id: string) {
  const password = cardPassword[id]
  if (!password) {
    message.value = t('instances.persistNeedPassword')
    return
  }
  try {
    await rpc('secrets.setPassword', { connectionId: id, password })
    cardPassword[id] = ''
    await load()
    emit('updated')
  } catch (error) {
    await credentialError(id, error)
  }
}

async function clearPassword(id: string) {
  try {
    const password = cardPassword[id] || undefined
    await rpc('secrets.clearPassword', { connectionId: id, password })
    cardPassword[id] = ''
    await load()
    emit('updated')
  } catch (error) {
    await credentialError(id, error)
  }
}

async function reenterSecret({ id, baseUrl }: PlatformConnection) {
  const secret = reenter[id]
  if (!secret || saving.has(id)) return
  saving.add(id)
  message.value = ''
  try {
    const hostPermissionOrigin = normalizeBaseUrl(baseUrl).hostPermissionOrigin
    // Chrome requires the request in the click handler, before any RPC or storage read.
    await requestExactOrigin(permissions, hostPermissionOrigin)
    await rpc('secrets.put', { connectionId: id, hostPermissionOrigin, secret })
    reenter[id] = ''
    await load()
    emit('updated')
  } catch (error) {
    const code = (error as { code?: string })?.code
    if (code === 'CREDENTIAL_CLEANUP_PENDING') return await credentialError(id, error)
    message.value = code === 'PERMISSION_DENIED'
      ? t('instances.permissionDenied') : t('refresh.failed')
  } finally {
    saving.delete(id)
  }
}

async function remove(id: string) {
  try {
    await rpc('connections.remove', { id })
    await load()
    emit('updated')
  } catch (error) {
    await credentialError(id, error)
  }
}

async function test(id: string) {
  if (testingId.value) return
  testingId.value = id
  try {
    await rpc('connections.test', { id })
    await load()
  } finally {
    testingId.value = ''
  }
}

async function imported() {
  await load()
  emit('updated')
}

onMounted(load)
defineExpose({ load })
</script>

<template>
  <div class="space-y-3">
    <div v-if="cleanupPending" class="card space-y-2 text-xs" role="alert" data-testid="cleanup-warning">
      <p class="text-red-500">{{ t('instances.cleanupPending') }}</p>
      <button class="btn btn-secondary" type="button" data-testid="retry-cleanup" :disabled="cleaning" @click="retryCleanup">
        {{ t('instances.retryCleanup') }}
      </button>
    </div>
    <PortablePanel :connections="connections" :statuses="vaultStatus" @updated="imported" />
    <div class="card space-y-2" data-testid="add-instance">
      <div class="text-sm font-medium">{{ t('instances.add') }}</div>
      <input v-model="form.name" class="field" data-testid="instance-name" :placeholder="t('instances.name')" />
      <input v-model="form.baseUrl" class="field" data-testid="instance-url" :placeholder="t('instances.url')" />
      <select v-model="form.authMode" class="field">
        <option value="admin-api-key">admin-api-key</option>
        <option value="jwt">jwt</option>
      </select>
      <input v-model="form.secret" class="field" data-testid="instance-secret" type="password" autocomplete="off" :placeholder="t('instances.secret')" />
      <label class="flex items-center gap-2 text-xs">
        <input v-model="form.readOnly" type="checkbox" /> {{ t('instances.readOnly') }}
      </label>
      <label class="flex items-center gap-2 text-xs">
        <input v-model="form.persistSecrets" type="checkbox" data-testid="persist-secrets" @change="onPersistChange" />
        {{ t('instances.persist') }}
      </label>
      <label class="flex items-center gap-2 text-xs">
        <input v-model="form.lockSecrets" type="checkbox" data-testid="lock-secrets" @change="onLockChange" />
        {{ t('instances.lockSecrets') }}
      </label>
      <p class="text-[11px] text-accent-500">{{ t('instances.persistHint') }}</p>
      <input
        v-if="form.lockSecrets"
        v-model="persistPassword"
        class="field"
        type="password"
        data-testid="persist-password"
        :placeholder="t('instances.vaultPassword')"
      />
      <button class="btn btn-primary" type="button" data-testid="add-instance-submit" :disabled="submitting" @click="add">
        <BusySpinner v-if="submitting" />
        {{ submitting ? t('busy.loading') : t('instances.testSave') }}
      </button>
      <p v-if="message" class="text-xs text-red-500">{{ message }}</p>
    </div>
    <div v-for="c in connections" :key="c.id" class="card space-y-1 text-xs" data-testid="connection-card">
      <div class="flex items-center justify-between">
        <span class="font-medium">{{ c.name }}</span>
        <ConnectionHealthBadge :status="c.status" />
      </div>
      <div>{{ c.baseUrl }}</div>
      <div v-if="c.importedUsage" class="text-accent-500">
        {{ t('portable.imported') }} · {{ t('portable.usage', { ...c.importedUsage, cost: c.importedUsage.actualCost }) }}
      </div>
      <div>{{ t('instances.version', { version: c.version || '—' }) }} · {{ c.readOnly ? t('instances.readOnlyOn') : t('instances.writesOn') }}</div>
      <div data-testid="vault-status">
        {{ vaultStatus[c.id]?.cleanupPending ? t('instances.cleanupStatus') : t('instances.vault', { status: vaultStatus[c.id]?.status || 'missing' }) }}
      </div>
      <div>{{ t('instances.capabilities') }} {{ Object.entries(c.capabilities).map(([k, v]) => `${k}:${v}`).join(' · ') || '—' }}</div>
      <div v-if="vaultStatus[c.id]?.status === 'missing' && !vaultStatus[c.id]?.cleanupPending" class="flex gap-2">
        <input
          :value="reenter[c.id]"
          class="field"
          type="password"
          data-testid="reenter-secret"
          :disabled="saving.has(c.id)"
          autocomplete="off"
          :placeholder="t('instances.reenter')"
          @input="reenter[c.id] = ($event.target as HTMLInputElement).value"
        />
        <button class="btn btn-primary" type="button" data-testid="reenter-submit" :disabled="saving.has(c.id)" @click="reenterSecret(c)">{{ t('instances.saveSecret') }}</button>
      </div>
      <div v-if="vaultStatus[c.id]?.status === 'locked'" class="flex gap-2">
        <button class="btn btn-primary" type="button" data-testid="card-unlock" @click="emit('unlock')">{{ t('instances.unlockVault') }}</button>
      </div>
      <div v-if="vaultStatus[c.id]?.status === 'available' && !vaultStatus[c.id]?.encrypted && !vaultStatus[c.id]?.cleanupPending" class="flex gap-2">
        <input
          :value="cardPassword[c.id]"
          class="field"
          type="password"
          data-testid="set-password-input"
          autocomplete="off"
          :placeholder="t('instances.vaultPassword')"
          @input="cardPassword[c.id] = ($event.target as HTMLInputElement).value"
        />
        <button class="btn btn-secondary" type="button" data-testid="set-password" @click="setPassword(c.id)">
          {{ t('instances.setPassword') }}
        </button>
      </div>
      <div v-if="vaultStatus[c.id]?.encrypted && vaultStatus[c.id]?.status !== 'missing'" class="flex gap-2">
        <input
          v-if="vaultStatus[c.id]?.status === 'locked'"
          :value="cardPassword[c.id]"
          class="field"
          type="password"
          data-testid="clear-password-input"
          autocomplete="off"
          :placeholder="t('instances.vaultPassword')"
          @input="cardPassword[c.id] = ($event.target as HTMLInputElement).value"
        />
        <button class="btn btn-secondary" type="button" data-testid="clear-password" @click="clearPassword(c.id)">
          {{ t('instances.clearPassword') }}
        </button>
      </div>
      <div class="flex flex-wrap gap-2">
        <button class="btn btn-secondary" type="button" data-testid="test-connection" :disabled="Boolean(testingId)" @click="test(c.id)">
          <BusySpinner v-if="testingId === c.id" />
          {{ t('instances.test') }}
        </button>
        <button class="btn btn-danger" type="button" data-testid="delete-connection" @click="remove(c.id)">{{ t('instances.delete') }}</button>
      </div>
    </div>
  </div>
</template>

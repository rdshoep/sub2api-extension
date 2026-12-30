<script setup lang="ts">
import { useConnectionSync } from '@/core/messaging/connection-sync'
import { computed, onMounted, ref } from 'vue'
import AppShell from '@/components/AppShell.vue'
import EmptyState from '@/components/EmptyState.vue'
import SecretUnlockDialog from '@/components/SecretUnlockDialog.vue'
import OverviewView from '@/views/OverviewView.vue'
import AccountsView from '@/views/AccountsView.vue'
import UsersView from '@/views/UsersView.vue'
import ErrorsView from '@/views/ErrorsView.vue'
import InstancesView from '@/views/InstancesView.vue'
import { rpc } from '@/core/messaging/client'
import type { PlatformConnection } from '@/domain/models'
import { useUiStore } from '@/stores/ui'
import { applyDocumentLang, t } from '@/i18n'

const ui = useUiStore()
const connections = ref<PlatformConnection[]>([])
const unlockOpen = ref(false)
const panel = ref<{ load?: () => Promise<void> } | null>(null)

const scope = computed(() => connections.value.map(c => [c.id, c.revision].join(':')).join(','))
let generation = 0

async function syncConnections() {
  const current = ++generation
  const rows = await rpc('connections.list')
  if (current !== generation) return
  connections.value = rows
  ui.ensureConnection(rows.map(c => c.id))
  return rows
}

useConnectionSync(() => { void syncConnections() })

async function refresh() {
  const active = panel.value
  if (await syncConnections() && active === panel.value) await active?.load?.()
}

async function openAdmin() {
  const id = ui.connectionId === '__all__' ? connections.value[0]?.id : ui.connectionId
  if (!id) return
  const links = await rpc('links.get', { connectionId: id })
  window.open(links.dashboard, '_blank')
}

async function lockVault() {
  await rpc('secrets.lock')
  unlockOpen.value = false
  await refresh()
}

async function unlockVault(password: string) {
  const result = await rpc('secrets.unlock', { password })
  if (result.ok) unlockOpen.value = false
  await refresh()
}

onMounted(async () => {
  ui.applyTheme()
  applyDocumentLang()
  const rows = await syncConnections()
  if (!rows || ui.view !== 'overview') return
  if (!rows.length) {
    ui.setView('instances')
    return
  }
  const statuses = await Promise.all(
    rows.map((c) => rpc('secrets.status', { connectionId: c.id })),
  )
  if (ui.view === 'overview' && statuses.every(s => s.status !== 'available')) ui.setView('instances')
})
</script>

<template>
  <AppShell :connections="connections" @refresh="refresh" @open-admin="openAdmin" @lock="lockVault" @unlock="unlockOpen = true">
    <EmptyState v-if="!connections.length && ui.view === 'overview'" :title="t('instances.emptyTitle')" :body="t('instances.emptyBody')" />
    <OverviewView v-else-if="ui.view === 'overview'" :key="scope + ':overview'" ref="panel" />
    <AccountsView v-else-if="ui.view === 'accounts'" :key="scope + ':accounts'" ref="panel" />
    <UsersView v-else-if="ui.view === 'users'" :key="scope + ':users'" ref="panel" />
    <ErrorsView v-else-if="ui.view === 'errors'" :key="scope + ':errors'" ref="panel" />
    <InstancesView v-else ref="panel" @updated="refresh" @unlock="unlockOpen = true" />
    <SecretUnlockDialog :open="unlockOpen" @cancel="unlockOpen = false" @unlock="unlockVault" />
  </AppShell>
</template>

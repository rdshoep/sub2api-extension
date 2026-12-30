<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { rpc } from '@/core/messaging/client'
import { decodeSnapshot, encodeSnapshot, MAX_IMPORT_BYTES, MAX_SITES, previewMerge, type PortableSnapshot } from '@/domain/portable'
import type { PlatformConnection, VaultUiStatus } from '@/domain/models'
import { t } from '@/i18n'

const props = defineProps<{
  connections: PlatformConnection[]
  statuses: Record<string, { status: VaultUiStatus }>
}>()
const emit = defineEmits<{ (e: 'updated'): void }>()
const diagnostics = ref<PortableSnapshot | null>(null)
const health = ref<{ unsupported: boolean; ignored: number } | null>(null)
const candidate = ref<PortableSnapshot | null>(null)
const busy = ref(false)
const failed = ref(false)
const invalid = ref(false)
const result = ref<{ added: number; skipped: number } | null>(null)
const preview = computed(() => candidate.value && previewMerge(candidate.value, props.connections))
const available = computed(() => props.connections.filter(c => props.statuses[c.id]?.status === 'available').length)
watch(() => props.connections, () => { diagnostics.value = null })

async function action(task: () => Promise<void>) {
  if (busy.value) return
  failed.value = false
  invalid.value = false
  result.value = null
  busy.value = true
  try {
    await task()
  } catch {
    failed.value = true
  } finally {
    busy.value = false
  }
}

function inspect(format?: 'json' | 'csv') {
  return action(async () => {
    const snapshot = await rpc('portable.export')
    if (!format) {
      health.value = await rpc('portable.check')
      diagnostics.value = snapshot
      return
    }
    const blob = new Blob([encodeSnapshot(snapshot, format)], {
      type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json',
    })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = 'sub2api-snapshot-v1.' + format
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  })
}

function select(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  candidate.value = null
  if (!file) return
  return action(async () => {
    try {
      if (file.size > MAX_IMPORT_BYTES) {
        invalid.value = true
        return
      }
      candidate.value = decodeSnapshot(await file.text())
    } catch {
      invalid.value = true
    }
  })
}

function confirm() {
  if (!candidate.value || !preview.value?.added.length || preview.value.overLimit) return
  const { added, skipped } = preview.value
  return action(async () => {
    const merged = await rpc('portable.import', { snapshot: { version: 1, sites: added } })
    result.value = { added: merged.added, skipped: skipped + merged.skipped }
    candidate.value = null
    diagnostics.value = null
    emit('updated')
  })
}
</script>

<template>
  <details class="card text-xs" data-testid="portable-panel">
    <summary class="cursor-pointer font-medium">{{ t('portable.title') }}</summary>
    <div class="mt-3 space-y-2">
      <p class="text-accent-500">{{ t('portable.help') }}</p>
      <div class="flex flex-wrap gap-1">
        <button
          v-for="format in (['json', 'csv'] as const)" :key="format" class="btn btn-secondary px-2 py-1 text-xs"
          type="button" :data-testid="'export-' + format" :disabled="busy" @click="inspect(format)"
        >
          {{ format.toUpperCase() }} ↓
        </button>
        <button class="btn btn-secondary px-2 py-1 text-xs" data-testid="diagnose" type="button" :disabled="busy" @click="inspect()">
          {{ t('portable.diagnose') }}
        </button>
      </div>
      <div v-if="diagnostics" class="space-y-1 break-words rounded-xl bg-accent-100 p-2 dark:bg-dark-800" data-testid="diagnostics">
        <p v-if="health" data-testid="registry-health" :class="{ 'text-amber-600': health.unsupported || health.ignored }">
          {{ health.unsupported ? t('portable.unsupported') : health.ignored ? t('portable.ignored', { count: health.ignored }) : t('portable.registry') }}
        </p>
        <p>{{ t('portable.check', { sites: diagnostics.sites.length, ready: available, usage: diagnostics.sites.filter(s => s.usage).length }) }}</p>
        <div v-for="(site, i) in diagnostics.sites" :key="i">
          <div class="font-medium">{{ site.origin }} · {{ statuses[connections[i]?.id]?.status || 'missing' }}</div>
          <p>{{ site.usage ? t('portable.usage', { ...site.usage, cost: site.usage.actualCost }) : t('portable.noUsage') }}</p>
        </div>
      </div>
      <p>{{ t('portable.policy') }}</p>
      <label class="block">
        {{ t('portable.input') }}
        <input type="file" accept=".json,.csv" class="mt-1 block w-full" data-testid="snapshot-file" :disabled="busy" @change="select" />
      </label>
      <div v-if="preview" class="space-y-2" data-testid="snapshot-preview">
        <p class="font-medium">{{ t('portable.preview', { added: preview.added.length, skipped: preview.skipped }) }}</p>
        <p v-if="preview.overLimit" class="text-red-500" role="alert">{{ t('portable.limit', { count: MAX_SITES }) }}</p>
        <ul class="max-h-40 space-y-1 overflow-y-auto break-words">
          <li v-for="site in preview.added" :key="site.origin">
            {{ site.origin }} · {{ site.authMode }}
            <div v-if="site.usage" class="text-accent-500">{{ t('portable.usage', { ...site.usage, cost: site.usage.actualCost }) }}</div>
          </li>
        </ul>
        <div class="flex gap-2">
          <button class="btn btn-primary py-1 text-xs" type="button" data-testid="confirm-import" :disabled="busy || preview.overLimit || !preview.added.length" @click="confirm">{{ t('portable.import') }}</button>
          <button class="btn btn-secondary py-1 text-xs" type="button" :disabled="busy" @click="candidate = null">{{ t('portable.cancel') }}</button>
        </div>
      </div>
      <p v-if="failed || invalid" class="text-red-500" role="alert">{{ t(invalid ? 'portable.invalid' : 'refresh.failed') }}</p>
      <p v-if="result" data-testid="snapshot-result" role="status">{{ t('portable.done', result) }}</p>
    </div>
  </details>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import AccountQuotaCard from '@/components/AccountQuotaCard.vue'
import EntityGrid from '@/components/EntityGrid.vue'
import PartialFailureBanner from '@/components/PartialFailureBanner.vue'
import { useLatestLoad } from '@/core/messaging/latest'
import { accountRisk, type QuotaSort } from '@/domain/forecast'
import { t } from '@/i18n'
import { rpc } from '@/core/messaging/client'
import type { NormalizedAccount } from '@/domain/models'
import { useUiStore } from '@/stores/ui'
import { usePinStore } from '@/stores/pins'
import { sortAccountsByPin } from '@/domain/platforms'
import SkeletonBlock from '@/components/SkeletonBlock.vue'

const ui = useUiStore()
const pins = usePinStore()
const items = ref<NormalizedAccount[]>([])
const now = ref(Date.now())
const order = ref<QuotaSort>('default')
const latest = useLatestLoad()
const card = useLatestLoad()
const thresholds = ref<Record<string, number>>({})
const loadError = ref('')
let timer: ReturnType<typeof setInterval>

function readThreshold(uid: string): number {
  try {
    const value = localStorage.getItem('sub2api:threshold:v1:' + uid)
    if (value && /^\d{1,3}$/.test(value) && Number(value) <= 100) return Number(value)
  } catch {}
  return 15
}

function setThreshold(uid: string, value: number) {
  if (!Number.isInteger(value) || value < 0 || value > 100) return
  thresholds.value[uid] = value
  try {
    localStorage.setItem('sub2api:threshold:v1:' + uid, String(value))
  } catch {
    loadError.value = t('accounts.saveFailed')
  }
}

const visibleItems = computed(() => {
  const records = items.value.map(account => {
    const limit = thresholds.value[account.uid] ?? 15
    return { account, uid: account.uid, limit, risk: accountRisk(account, limit, now.value) }
  })
  if (order.value === 'remaining') records.sort((a, b) => a.risk.remaining - b.risk.remaining)
  if (order.value === 'urgent') {
    records.sort((a, b) => a.risk.urgent - b.risk.urgent || a.risk.remaining - b.risk.remaining)
  }
  return sortAccountsByPin(records, pins.uids)
})
const alerts = computed(() => visibleItems.value.filter(row => row.risk.alert).length)
const failures = ref<Array<{ connectionId: string; message: string }>>([])
const loading = ref(false)
const refreshingUid = ref('')

function load() {
  const connectionId = ui.connectionId
  return latest.run(connectionId, async current => {
    loading.value = true
    loadError.value = ''
    try {
      for (const cacheOnly of [true, false]) {
        if (cacheOnly && items.value.length) continue
        const result = await rpc('accounts.list', { connectionId, cacheOnly }).catch(error => {
          if (!cacheOnly) throw error
        })
        if (!current()) return
        if (!result) continue
        for (const { uid } of result.items) thresholds.value[uid] ??= readThreshold(uid)
        items.value = result.items
        failures.value = result.failures
        now.value = Date.now()
      }
    } catch {
      if (current()) loadError.value = t('refresh.failed')
    } finally {
      if (current()) loading.value = false
    }
  })
}

function refresh(account: NormalizedAccount) {
  if (refreshingUid.value || loading.value) return
  return card.run(account.uid, async current => {
    refreshingUid.value = account.uid
    try {
      await rpc('accounts.refreshQuota', { connectionId: account.connectionId, accountId: account.id, force: true })
      if (current()) await load()
    } catch {
      if (current()) loadError.value = t('refresh.failed')
    } finally {
      if (current()) refreshingUid.value = ''
    }
  })
}

onMounted(() => {
  void load()
  timer = setInterval(() => { now.value = Date.now() }, 1000)
})
onUnmounted(() => clearInterval(timer))
watch(() => ui.connectionId, () => {
  card.cancel()
  refreshingUid.value = ''
  items.value = []
  failures.value = []
  void load()
}, { flush: 'sync' })
defineExpose({ load })
</script>

<template>
  <div class="space-y-2">
    <div class="flex items-center justify-between gap-2 text-xs">
      <span data-testid="alert-count" :class="alerts ? 'font-semibold text-red-500' : 'text-accent-500'">{{ t('accounts.alerts', { count: alerts }) }}</span>
      <label class="flex items-center gap-2">{{ t('accounts.order') }}
        <select v-model="order" class="field w-auto py-1 text-xs" data-testid="quota-sort">
          <option value="default">{{ t('accounts.default') }}</option>
          <option value="remaining">{{ t('accounts.remaining') }}</option>
          <option value="urgent">{{ t('accounts.urgent') }}</option>
        </select>
      </label>
    </div>
    <p class="text-[11px] text-accent-500">{{ t('accounts.help') }}</p>
    <PartialFailureBanner :failures="failures" />
    <p v-if="loadError" class="text-xs text-red-500" role="alert">{{ loadError }}</p>
    <div v-if="loading && !items.length" class="grid grid-cols-2 gap-2" data-testid="accounts-skeleton">
      <SkeletonBlock v-for="n in 4" :key="n" class="h-32" />
    </div>
    <EntityGrid v-else>
      <AccountQuotaCard
        v-for="{ account, risk, limit } in visibleItems"
        :key="account.uid"
        :account="account"
        :risk="risk"
        :threshold="limit"
        @threshold="setThreshold(account.uid, $event)"
        :pinned="pins.isPinned(account.uid)"
        :refreshing="refreshingUid === account.uid"
        :refresh-disabled="loading || Boolean(refreshingUid)"
        @pin="pins.toggle($event.uid)"
        @refresh="refresh"
      />
    </EntityGrid>
  </div>
</template>

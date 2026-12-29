<script setup lang="ts">
import type { NormalizedAccount } from '@/domain/models'
import type { accountRisk } from '@/domain/forecast'
import { formatResetRemaining, quotaWindowLabel } from '@/domain/quota'
import QuotaRingPair from './QuotaRingPair.vue'
import PlatformLogo from './PlatformLogo.vue'
import { platformMeta } from '@/domain/platforms'
import { t } from '@/i18n'
import BusySpinner from './BusySpinner.vue'

const props = defineProps<{
  account: NormalizedAccount
  threshold?: number
  risk?: ReturnType<typeof accountRisk>
  pinned?: boolean
  refreshing?: boolean
  refreshDisabled?: boolean
}>()
const emit = defineEmits<{
  (e: 'threshold', value: number): void
  (e: 'pin', account: NormalizedAccount): void
  (e: 'refresh', account: NormalizedAccount): void
}>()

function changeThreshold(event: Event) {
  const input = event.target as HTMLInputElement
  if (!input.value || !input.validity.valid) input.value = String(props.threshold)
  else emit('threshold', input.valueAsNumber)
}
</script>

<template>
  <div class="card min-w-0 space-y-1.5 p-2 transition-opacity" data-testid="account-card" :data-alert="risk?.alert" :style="risk?.alert ? { borderColor: 'var(--ring-critical)' } : undefined" :data-pinned="pinned ? '1' : '0'" :class="refreshing ? 'opacity-60' : ''">
    <div class="flex items-start justify-between gap-1">
      <div class="flex min-w-0 items-center gap-1.5">
        <PlatformLogo :platform="account.upstreamPlatform" :size="20" />
        <div class="min-w-0">
          <div class="truncate text-xs font-medium" data-testid="account-name">{{ account.name }}</div>
          <div class="truncate text-[10px] text-accent-500">
            {{ platformMeta(account.upstreamPlatform).label }}
            <span v-if="account.status !== 'active'"> · {{ account.status }}</span>
          </div>
        </div>
      </div>
      <div class="flex flex-col items-end">
        <button
          class="btn btn-ghost px-1 py-0.5 text-xs"
          type="button"
          data-testid="pin-account"
          :aria-pressed="pinned"
          :title="pinned ? t('accounts.unpin') : t('accounts.pin')"
          @click="emit('pin', account)"
        >
          {{ pinned ? '★' : '☆' }}
        </button>
        <button
          class="btn btn-ghost px-1 py-0.5 text-[11px]"
          type="button"
          data-testid="refresh-account"
          :title="t('accounts.refreshQuota')"
          :disabled="refreshing || refreshDisabled"
          @click="emit('refresh', account)"
        >
          <BusySpinner v-if="refreshing" />
          <span v-else>↻</span>
        </button>
      </div>
    </div>
    <QuotaRingPair :windows="account.quotaWindows" />
    <div class="space-y-1 text-[10px] tabular-nums">
      <div v-for="item in risk?.windows" :key="item.window.id" data-testid="forecast" :class="item.alert ? 'font-semibold text-red-500' : 'text-accent-500'">
        <span>{{ quotaWindowLabel(item.window) }} · </span>
        <template v-if="item.remaining === null">—</template>
        <template v-else-if="item.remaining === 0">{{ t('accounts.depleted') }}</template>
        <template v-else-if="item.rate === null">{{ t('accounts.sampling') }}</template>
        <template v-else-if="item.rate === 0">{{ t('accounts.steady') }}</template>
        <template v-else>
          {{ t('accounts.burn', { rate: item.rate.toFixed(1) }) }} · {{ item.seconds === 0 ? t('accounts.due') : t('accounts.estimate', { time: formatResetRemaining(item.seconds) }) }}
          <span v-if="item.resetSeconds !== null"> · {{ t(item.beforeReset ? 'accounts.earlier' : 'accounts.later') }}</span>
        </template>
      </div>
    </div>
    <label v-if="threshold !== undefined" class="flex items-center justify-between gap-1 text-[11px]" :class="{ 'font-semibold text-red-500': risk?.alert }">
      <span>{{ t('accounts.threshold') }} ≤</span>
      <span class="flex items-center gap-1">
        <input
          class="field w-16 px-2 py-1 text-xs" type="number" min="0" max="100" step="1" :value="threshold"
          data-testid="quota-threshold"
          @change="changeThreshold($event)"
        />%
      </span>
    </label>
  </div>
</template>

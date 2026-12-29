<script setup lang="ts">
import type { QuotaWindow } from '@/domain/models'
import { resetTime } from '@/domain/forecast'
import { quotaWindowLabel } from '@/domain/quota'
import QuotaRing from './QuotaRing.vue'

defineProps<{ windows: QuotaWindow[] }>()

function resetAt(window: QuotaWindow) {
  const at = resetTime(window)
  return at === null ? window.resetAt : new Date(at).toISOString()
}
</script>

<template>
  <div class="flex justify-around gap-1">
    <QuotaRing
      v-for="w in windows.slice(0, 2)"
      :key="w.id"
      :label="quotaWindowLabel(w)"
      :remaining-percent="w.remainingPercent"
      :used-percent="w.usedPercent"
      :state="w.state"
      :over-limit="w.overLimit"
      :remaining-seconds="resetTime(w) === null ? w.remainingSeconds : null"
      :reset-at="resetAt(w)"
      :size="56"
    />
  </div>
</template>

import { onMounted, onUnmounted } from 'vue'
import { CONNECTIONS_KEY } from '@/core/connections/registry'
import { CLEANUP_PREFIX } from '@/core/security/secret-vault'

export function useConnectionSync(refresh: () => void) {
  const api = (globalThis as { chrome?: typeof browser }).chrome?.storage?.onChanged
  const changed = (changes: object, area: string) => {
    if (area === 'local' && (Object.hasOwn(changes, CONNECTIONS_KEY)
      || Object.keys(changes).some(key => key.startsWith(CLEANUP_PREFIX)))) refresh()
  }
  onMounted(() => api?.addListener(changed))
  onUnmounted(() => api?.removeListener(changed))
}

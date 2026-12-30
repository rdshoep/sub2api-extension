import { onScopeDispose } from 'vue'

export function useLatestLoad() {
  let active: { key: string; promise: Promise<void> } | undefined
  const cancel = () => { active = undefined }
  onScopeDispose(cancel)

  function run(key: string, task: (current: () => boolean) => Promise<void>) {
    if (active?.key === key) return active.promise
    const current = (): boolean => active?.promise === promise
    const promise: Promise<void> = Promise.resolve().then(() => current() ? task(current) : undefined).finally(() => {
      if (current()) cancel()
    })
    active = { key, promise }
    return promise
  }

  return { run, cancel }
}

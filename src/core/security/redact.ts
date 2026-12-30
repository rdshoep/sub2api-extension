const SENSITIVE = /authorization|cookie|apikey|token|password|passphrase|secret|session|jwt/i
const MASK = '[REDACTED]'

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE.test(key.replace(/[^a-z]/gi, ''))
}

export function redactSecrets(value: unknown, knownSecret?: string): string {
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, (key, item) =>
      isSensitiveKey(key) ? MASK : item) ?? ''
  } catch {
    return MASK
  }
  if (knownSecret) text = text.replaceAll(knownSecret, MASK)
  return text
    .replace(/\b(?:set-cookie|cookie|authorization|proxy-authorization)["']?\s*[:=][^\r\n]*/gi, MASK)
    .replace(/\b(?:bearer|basic)\s+[^\s,;"']+/gi, MASK)
    .replace(/\b[\w-]*(?:api[-_ ]?key|token|secret|password|passphrase|session(?:[-_]?id)?|jwt)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;&]+)/gi, MASK)
    .replace(/\b(?:eyJ[\w-]*\.[\w-]+\.[\w-]+|sk-[\w-]{8,})/g, MASK)
}

export function maskHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([key, value]) =>
    [key, isSensitiveKey(key) ? MASK : redactSecrets(value)]))
}

export function safeLog(_level: 'info' | 'warn' | 'error', _message: string, extra?: unknown): void {
  if (import.meta.env?.DEV && import.meta.env?.MODE === 'development') {
    const redacted = extra === undefined ? '' : redactSecrets(extra)
    console[_level](redactSecrets(_message), redacted)
  }
}

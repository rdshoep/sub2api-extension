import { joinApiPath } from './base-url'
import { EnvelopeError, unwrapEnvelope } from './envelope'
import { isAbortError, mapHttpError, type StructuredError } from './errors'
import { safeLog } from '../security/redact'
import type { AuthMode } from '@/domain/models'

export const ADMIN_UI_REQUEST_HEADER = 'X-Admin-UI-Request'

export interface AuthSecret {
  mode: AuthMode
  secret: string
}

export interface HttpRequest {
  apiBase: string
  path: string
  method?: string
  retryReadOnlyPost?: boolean
  query?: Record<string, string | number | boolean | undefined | null>
  body?: unknown
  auth: AuthSecret
  timezone?: string
  acceptLanguage?: string
  signal?: AbortSignal
  etag?: string | null
  timeoutMs?: number
}

export interface HttpResponse<T> {
  data: T
  etag?: string | null
  notModified?: boolean
  status: number
}

export interface HttpClientOptions {
  fetchImpl?: typeof fetch
  now?: () => Date
}

export class HttpClientError extends Error {
  readonly structured: StructuredError
  constructor(structured: StructuredError) {
    super(structured.message)
    this.name = 'HttpClientError'
    this.structured = structured
  }
}

export function buildAdminHeaders(auth: AuthSecret, acceptLanguage = 'zh-CN'): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'Accept-Language': acceptLanguage,
    [ADMIN_UI_REQUEST_HEADER]: '1',
  }
  if (auth.mode === 'admin-api-key') {
    headers['x-api-key'] = auth.secret
  } else {
    headers.Authorization = `Bearer ${auth.secret}`
  }
  return headers
}

export class TypedHttpClient {
  private readonly fetchImpl: typeof fetch

  constructor(opts: HttpClientOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis)
  }

  async request<T>(req: HttpRequest): Promise<HttpResponse<T>> {
    const method = (req.method ?? 'GET').toUpperCase()
    const url = new URL(joinApiPath(req.apiBase, req.path))
    const query = { ...(req.query ?? {}) }
    if (method === 'GET') {
      query.timezone = req.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    }
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue
      url.searchParams.set(key, typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value))
    }

    const headers = buildAdminHeaders(req.auth, req.acceptLanguage)
    if (req.etag) headers['If-None-Match'] = req.etag

    const controller = new AbortController()
    const { signal } = controller
    const onParentAbort = () => controller.abort()
    const timeout = setTimeout(onParentAbort, req.timeoutMs ?? 15_000)
    req.signal?.addEventListener('abort', onParentAbort)
    const canceled = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Canceled', 'AbortError')))
    })
    if (req.signal?.aborted) controller.abort()

    try {
      const attempts = method === 'GET' || (method === 'POST' && req.retryReadOnlyPost) ? 3 : 1
      for (let attempt = 1; attempt <= attempts; attempt++) {
        if (signal.aborted) return await canceled
        safeLog('info', 'http.request', { method, attempt })
        const response = await Promise.race([this.fetchImpl(url.toString(), {
          method, headers, signal, credentials: 'omit', redirect: 'error',
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
        }), canceled])
        const status = response.status
        const etag = response.headers.get('etag')
        if (status === 304) return { data: undefined as T, etag, notModified: true, status }
        if ((status === 429 || status >= 500) && attempt < attempts) {
          void response.body?.cancel().catch(() => {})
          const retryAfter = response.headers.get('retry-after')
          const delay = retryAfter && !Number.isFinite(Number(retryAfter))
            ? Date.parse(retryAfter) - Date.now() : Number(retryAfter) * 1000
          let timer: ReturnType<typeof setTimeout>
          const pause = new Promise<void>(resolve => {
            timer = setTimeout(resolve, Math.min(60_000, Math.max(250 * 2 ** (attempt - 1), delay || 0)))
          })
          try {
            await Promise.race([pause, canceled])
          } finally {
            clearTimeout(timer!)
          }
          continue
        }
        const text = await Promise.race([response.text(), canceled])
        let json: unknown = null
        try {
          if (text) json = JSON.parse(text)
        } catch {
          if (response.ok) throw new HttpClientError({ kind: 'http', status, message: 'Invalid server response' })
        }
        if (!response.ok) {
          const error = json as { code?: unknown; message?: unknown } | null
          const disabled = error?.code === 'OPS_DISABLED' || error?.message === 'Ops monitoring is disabled'
          throw new HttpClientError(mapHttpError({
            status, code: disabled ? 'OPS_DISABLED' : undefined, message: 'HTTP ' + status,
          }))
        }
        return { data: unwrapEnvelope<T>(json, status), etag, status }
      }
      throw new Error('Retry limit reached')
    } catch (error) {
      if (error instanceof HttpClientError) throw error
      if (error instanceof EnvelopeError) {
        const code = typeof error.code === 'number' ? error.code : undefined
        throw new HttpClientError(mapHttpError({ status: error.status, code, message: 'API request failed' }))
      }
      if (signal.aborted || isAbortError(error)) {
        const aborted = req.signal?.aborted
        throw new HttpClientError({ kind: aborted ? 'canceled' : 'timeout', message: aborted ? 'Request canceled' : 'Request timed out' })
      }
      throw new HttpClientError(mapHttpError({ status: 0, message: 'Network request failed' }))
    } finally {
      clearTimeout(timeout)
      req.signal?.removeEventListener('abort', onParentAbort)
    }
  }
}

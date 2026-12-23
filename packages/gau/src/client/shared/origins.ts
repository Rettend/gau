/** Resolve auth routes against the actual page, never a document's mutable <base>. */
export function pageUrl(): string | undefined {
  if (typeof window !== 'undefined') return window.location?.href || window.location?.origin
}

export function canonicalBaseUrl(value: string): string {
  const page = pageUrl()
  if (!page && !URL.canParse(value)) return value.replace(/\/+$/, '')
  const url = new URL(value, page)
  if (!url.host || url.username || url.password || url.search || url.hash)
    throw new TypeError('Use an auth base URL with an origin and mount path only.')
  return url.href.replace(/\/+$/, '')
}

// Used only to compare relative URLs when there is no document to resolve them against.
const DETACHED_BASE = 'http://gau.invalid/'

/**
 * The base `fetch` resolves relative URLs against: `document.baseURI`, which a `<base>` element
 * can change, not `location.href`.
 */
export function documentBase(): string {
  try {
    if (typeof window !== 'undefined') {
      const baseURI = window.document?.baseURI
      if (baseURI) return baseURI
      if (window.location?.href) return window.location.href
    }
  }
  catch {}
  return DETACHED_BASE
}

/**
 * Resolves a request URL to an absolute one. Check trust on, and fetch, the result, so the URL that
 * was checked is the URL that is requested. A `Request` already carries an absolute URL.
 */
export function resolveRequestInput(input: RequestInfo | URL): RequestInfo | URL {
  if (typeof Request !== 'undefined' && input instanceof Request) return input
  try {
    return new URL(input instanceof URL ? input.href : String(input), documentBase()).href
  }
  catch {
    return input
  }
}

/** The origin of `url`, including custom-scheme origins such as `tauri://localhost`. */
export function originOf(url: string | URL, base?: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url, base)
  }
  catch {
    return null
  }
  if (parsed.origin !== 'null') return parsed.origin
  return parsed.host ? `${parsed.protocol}//${parsed.host}` : null
}

/**
 * The origins that may receive the Gau bearer token: the auth base URL and any
 * exact origins the app lists (for example its own API on another host).
 */
export function createTrustedOrigins(baseUrl: string, extra: readonly string[] = []): ReadonlySet<string> {
  const listed = extra.map((entry) => {
    const origin = originOf(entry)
    if (!origin) throw new TypeError(`fetchOrigins entry "${entry}" is not an absolute origin.`)
    return origin
  })
  const origins = new Set(listed)
  const base = originOf(baseUrl)
  if (base) origins.add(base)
  return origins
}

/** Whether a request to `input` may carry the Gau bearer token. */
export function isTrustedRequest(input: RequestInfo | URL, trusted: ReadonlySet<string>): boolean {
  const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const origin = originOf(target, documentBase())
  return origin !== null && trusted.has(origin)
}

/** A refreshed token is accepted only from a successful response that came from a trusted origin. */
export function isTrustedRefreshResponse(response: Response, trusted: ReadonlySet<string>): boolean {
  if (!response.ok || !response.url) return false
  const origin = originOf(response.url)
  return origin !== null && trusted.has(origin)
}

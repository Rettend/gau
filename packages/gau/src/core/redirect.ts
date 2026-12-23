import type { OriginPolicy } from './origins'
import { isTrustedOrigin } from './origins'

export interface RedirectPolicy extends OriginPolicy {
  redirectSchemes?: readonly string[]
  /** Accept `http://127.0.0.1:<port>` and `http://[::1]:<port>` with any explicit port (RFC 8252 §7.3). */
  allowLoopbackRedirects?: boolean
}

const relativeBase = 'https://redirect.invalid'
const blockedSchemes = new Set(['javascript:', 'data:', 'vbscript:', 'blob:', 'file:'])

// RFC 8252 §7.3: native apps listen on a loopback IP literal with a random port.
// Only plain http with an explicit port qualifies; `localhost` and https do not.
function isLoopbackRedirect(url: URL): boolean {
  return url.protocol === 'http:' && url.port !== ''
    && (url.hostname === '127.0.0.1' || url.hostname === '[::1]')
}

function safePath(path: string): boolean {
  // Check the path both as serialized and after interpreting escaped separators.
  // Ignore query values and fragments, which are not part of the navigation path.
  const decoded = path.replace(/%(?:25)*2f/gi, '/')
  return !decoded.startsWith('//')
    && !/%(?:25)*(?:5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(decoded)
    && !new URL(decoded, relativeBase).pathname.startsWith('//')
}

export function resolveRedirect(
  value: unknown,
  requestUrl?: string | URL,
  policy?: RedirectPolicy,
): string | null {
  if (typeof value !== 'string' || !value || /[\s\\\p{Cc}]/u.test(value))
    return null

  try {
    if (value.startsWith('/')) {
      if (value.startsWith('//'))
        return null
      const url = new URL(value, relativeBase)
      if (!safePath(url.pathname))
        return null
      return url.href.slice(relativeBase.length)
    }

    const url = new URL(value)
    if (url.username || url.password || blockedSchemes.has(url.protocol))
      return null
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      if (!/^https?:\/\/[^/]/i.test(value) || !safePath(url.pathname))
        return null
      const requestOrigin = requestUrl === undefined ? undefined : new URL(requestUrl).origin
      if (!isTrustedOrigin(url.origin, policy ?? {}, requestOrigin)
        && !(policy?.allowLoopbackRedirects && isLoopbackRedirect(url)))
        return null
    }
    else if (!(policy?.redirectSchemes?.some(scheme => scheme.toLowerCase() === url.protocol)
      || (policy && /^tauri:\/\/[^/]/i.test(value) && url.protocol === 'tauri:' && isTrustedOrigin(`tauri://${url.host}`, policy)))
      || (url.pathname.startsWith('/') && !safePath(url.pathname))) {
      return null
    }
    return url.href
  }
  catch {
    return null
  }
}

/**
 * Validate a redirect before rendering a link or navigating. Invalid targets fall back to `/`.
 * With no request URL or policy, only paths starting with a single `/` are accepted.
 */
export function safeRedirect(value: unknown, requestUrl?: string | URL, policy?: RedirectPolicy): string {
  return resolveRedirect(value, requestUrl, policy) ?? '/'
}

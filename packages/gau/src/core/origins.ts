import { GauConfigError } from './errors'

export function normalizeOrigin(origin: string): string | null {
  if (!/^[a-z][\w+.-]*:\/\/[^/?#@\\\s]+\/?$/i.test(origin)) return null
  try {
    const url = new URL(origin)
    if (url.host && !url.username && !url.password) {
      if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin
      if (url.protocol === 'tauri:') return `tauri://${url.host}`
    }
  }
  catch {}
  return null
}

export interface OriginPolicy {
  /** Full origins trusted besides the app's own, such as `https://app.example.com` or `tauri://localhost`. */
  trustedOrigins?: readonly string[]
  development?: boolean
  baseURL?: string
}

/** Validates and normalizes `trustedOrigins`. Plain HTTP is only allowed for `tauri.localhost` outside development. */
export function resolveTrustedOrigins(origins: readonly string[], development: boolean): string[] {
  if (!Array.isArray(origins))
    throw new GauConfigError('trustedOrigins must contain full origins, such as https://app.example.com.')
  return origins.map((origin) => {
    const normalized = typeof origin === 'string' ? normalizeOrigin(origin) : null
    if (!normalized)
      throw new GauConfigError('trustedOrigins must contain full origins, such as https://app.example.com.')
    const url = new URL(normalized)
    if (!development && url.protocol === 'http:' && url.hostname !== 'tauri.localhost')
      throw new GauConfigError(`trustedOrigins cannot contain plain HTTP origins outside development: ${normalized}.`)
    return normalized
  })
}

/**
 * An origin is trusted when it is the app's own origin (the baseURL origin, or the request origin when
 * baseURL is unset), a local HTTP origin in development, or listed in `trustedOrigins`.
 */
export function isTrustedOrigin(origin: string, policy: OriginPolicy, requestOrigin?: string): boolean {
  if (normalizeOrigin(origin) !== origin) return false
  const url = new URL(origin)
  const ownOrigin = policy.baseURL ? new URL(policy.baseURL).origin : requestOrigin
  return origin === ownOrigin
    || (!!policy.development && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    || !!policy.trustedOrigins?.includes(origin)
}

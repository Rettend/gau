import type { GauPlugin } from '../../core/plugins'
import { cookiePolicy, parseCookies } from '../../core/cookies'
import { GauConfigError } from '../../core/errors'
import { LAST_PROVIDER_COOKIE_NAME } from './shared'

export { LAST_PROVIDER_COOKIE_NAME } from './shared'

export interface LastUsedProviderOptions {
  /** Defaults to 'gau-last-provider'. Page scripts can read this cookie. */
  cookieName?: string
  /** Lifetime in seconds. Defaults to one year. */
  maxAge?: number
}

export interface LastUsedProviderApi {
  /** Null when the cookie is missing or names a provider that isn't configured. */
  getLastUsedProvider: (request: Request) => string | null
}

export type LastUsedProviderPlugin = GauPlugin<'lastUsedProvider', {
  api: LastUsedProviderApi
  client: { state: { lastUsedProvider: string | null } }
}>

export function lastUsedProvider({
  cookieName = LAST_PROVIDER_COOKIE_NAME, maxAge = 365 * 24 * 60 * 60,
}: LastUsedProviderOptions = {}): LastUsedProviderPlugin {
  return {
    id: 'lastUsedProvider',
    init({ auth }) {
      if (typeof cookieName !== 'string' || !/^[!#$%&'*+\-.^_`|~\w]+$/.test(cookieName) || /^__(?:Host-|Secure-)?gau-/i.test(cookieName))
        throw new GauConfigError('Plugin "lastUsedProvider" cookieName must be valid and must not use a reserved auth cookie prefix.')
      if (!Number.isSafeInteger(maxAge) || maxAge <= 0)
        throw new GauConfigError('Plugin "lastUsedProvider" maxAge must be a positive integer.')
      return {
        getLastUsedProvider(request) {
          const provider = parseCookies(request.headers.get('Cookie')).get(cookieName)
          return provider && auth.providerMap.has(provider) ? provider : null
        },
      }
    },
    hooks: {
      onSignIn({ auth, cookies, providerId, isLinking }) {
        if (!isLinking)
          cookies.set(cookieName, providerId, { ...cookiePolicy(auth, 'session'), httpOnly: false, maxAge })
      },
    },
  }
}

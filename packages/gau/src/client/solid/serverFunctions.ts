import type { PrepareRequestHook, ServerFunctionsClientConfig } from '@solidjs/web/server-functions/client'
import type { AuthClient, AuthClientOptions } from '../vanilla'
import { configureServerFunctionsClient } from '@solidjs/web/server-functions/client'
import { BROWSER } from 'esm-env'
import { ErrorCodes, GauClientError } from '../shared/errors'
import { createTrustedOrigins, isTrustedRefreshResponse, originOf, pageUrl } from '../shared/origins'
import { getSessionToken, handleRefreshedToken } from '../token'
import { createAuthClient } from '../vanilla'

type Connection = 'baseUrl' | 'strategy' | 'tokenStore' | 'fetchOrigins'

export interface ServerFunctionsOptions extends Partial<Pick<AuthClientOptions, Connection>> {
  /** Reuse the auth client's mount, strategy, trusted origins and token store. */
  client?: Pick<AuthClient, Connection>
  /** @default '/_server' */
  endpoint?: string
  /** Runs after Gau adds its bearer token. */
  prepareRequest?: PrepareRequestHook
  fetch?: ServerFunctionsClientConfig['fetch']
}

/** Bind Solid 2 server-function requests to one Gau client. */
export function configureServerFunctions(options: ServerFunctionsOptions = {}): void {
  if (!BROWSER || typeof window === 'undefined') return

  const page = pageUrl()
  const endpoint = new URL(options.endpoint ?? '/_server', page)
  const { baseUrl, strategy, tokenStore, fetchOrigins } = options.client ?? createAuthClient({
    ...options,
    baseUrl: options.baseUrl ?? new URL('/api/auth', endpoint).href,
  })
  const origin = originOf(endpoint)
  if (!origin || !createTrustedOrigins(baseUrl, fetchOrigins).has(origin))
    throw new GauClientError(ErrorCodes.UNTRUSTED_HOST)
  const trusted = new Set([origin])
  const getToken = () => strategy === 'token' ? getSessionToken(baseUrl, tokenStore) : null

  configureServerFunctionsClient({
    endpoint: endpoint.href,
    prepareRequest(init, context) {
      const token = getToken()
      const headers = new Headers(init.headers)
      if (token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`)
      const prepared: RequestInit = {
        ...init,
        headers,
        credentials: headers.has('Authorization') || strategy === 'token' ? 'omit' : init.credentials ?? 'include',
      }
      return options.prepareRequest?.(prepared, context) ?? prepared
    },
    async fetch(address, init) {
      const target = new URL(address, page)
      if (originOf(target) !== origin) throw new GauClientError(ErrorCodes.UNTRUSTED_HOST)
      const token = getToken()
      const authenticated = token && new Headers(init.headers).get('Authorization') === `Bearer ${token}`
      const response = await (options.fetch ?? globalThis.fetch)(target.href, strategy === 'token' ? { ...init, credentials: 'omit' } : init)
      if (authenticated && getToken() === token && isTrustedRefreshResponse(response, trusted))
        handleRefreshedToken(response, baseUrl, tokenStore)
      return response
    },
  })
}

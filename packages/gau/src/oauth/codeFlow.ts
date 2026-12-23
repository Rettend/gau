import type { AuthUser, OAuth2Provider, OAuthAuthorizationContext, OAuthTokens, RefreshedTokens } from './index'
import { s256 } from '../core/encoding'
import { GauConfigError } from '../core/errors'
import { toOAuthTokens } from './utils'

export type OAuthClientCredentials =
  | { clientSecret?: never; tokenEndpointAuthMethod?: 'none' }
  | { clientSecret: string; tokenEndpointAuthMethod?: 'client_secret_basic' | 'client_secret_post' }

export function resolveClientAuthentication(config: { clientSecret?: string; tokenEndpointAuthMethod?: string }) {
  const { clientSecret } = config
  const method = config.tokenEndpointAuthMethod ?? (clientSecret === undefined ? 'none' : 'client_secret_basic')
  if (method === 'none') {
    if (clientSecret !== undefined) throw new GauConfigError('Public clients must not send a client secret')
    return { tokenEndpointAuthMethod: method } as const
  }
  if (method !== 'client_secret_basic' && method !== 'client_secret_post')
    throw new GauConfigError('Unsupported token endpoint authentication method')
  if (typeof clientSecret !== 'string' || !clientSecret) throw new GauConfigError(`${method} requires a client secret`)
  return { tokenEndpointAuthMethod: method, clientSecret } as const
}

type ClientAuthentication = ReturnType<typeof resolveClientAuthentication>

export function secureEndpoint(value: unknown): string {
  if (typeof value !== 'string') throw new GauConfigError('Invalid provider endpoint')
  const url = URL.parse(value)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new GauConfigError('Provider endpoints must use HTTPS without credentials or fragments')
  return value
}

const protectedParams = [
  'client_id',
  'client_secret',
  'redirect_uri',
  'response_type',
  'response_mode',
  'scope',
  'state',
  'nonce',
  'code_challenge',
  'code_challenge_method',
  'request',
  'request_uri',
]

export async function authorizationUrl(options: {
  endpoint: string
  clientId: string
  context: OAuthAuthorizationContext
  scopes: readonly string[]
  params?: Record<string, string>
  nonce?: string
}): Promise<URL> {
  const { state, codeVerifier, callbackUri, params } = options.context
  if (!state || !codeVerifier || !callbackUri) throw new Error('Incomplete provider authorization request')
  const url = new URL(options.endpoint)
  for (const [key, value] of Object.entries({ ...options.params, ...params })) url.searchParams.set(key, value)
  for (const key of protectedParams) url.searchParams.delete(key)
  for (const [key, value] of Object.entries({
    client_id: options.clientId,
    redirect_uri: callbackUri,
    response_type: 'code',
    state,
    code_challenge: await s256(codeVerifier),
    code_challenge_method: 'S256',
  }))
    url.searchParams.set(key, value)
  if (options.scopes.length) url.searchParams.set('scope', options.scopes.join(' '))
  if (options.nonce !== undefined) {
    url.searchParams.set('nonce', options.nonce)
    url.searchParams.set('response_mode', 'query')
  }
  return url
}

export async function readProviderObject(response: Response, error: string): Promise<Record<string, unknown>> {
  if (!response.ok) throw new Error(error)
  const data: unknown = await response.json().catch(() => null)
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(error)
  return data as Record<string, unknown>
}

interface TokenEndpoint {
  fetch: typeof fetch
  url: string
  clientId: string
  auth: ClientAuthentication
}

/** Posts a token request. A refusal keeps the provider's `error` and `error_description` in the server-side cause. */
export async function requestTokens(
  { fetch, url, clientId, auth }: TokenEndpoint,
  params: Record<string, string>,
  failure: string,
): Promise<Record<string, unknown>> {
  const headers = new Headers({
    Accept: 'application/json',
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': 'gau',
  })
  const body = new URLSearchParams({ ...params, client_id: clientId })
  const encode = (value: string) => new URLSearchParams({ value }).toString().slice('value='.length)
  if (auth.tokenEndpointAuthMethod === 'client_secret_basic')
    headers.set('Authorization', `Basic ${btoa(`${encode(clientId)}:${encode(auth.clientSecret)}`)}`)
  else if (auth.tokenEndpointAuthMethod === 'client_secret_post') body.set('client_secret', auth.clientSecret)

  const response = await fetch(url, { method: 'POST', headers, body, redirect: 'manual' })
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null
  // GitHub refuses with status 200 and an `error` field.
  if (response.ok && data && typeof data === 'object' && !Array.isArray(data) && data.error === undefined) return data

  let reason = [`status ${response.status}`, data?.error, data?.error_description]
    .filter((part) => typeof part === 'string')
    .join(': ')
  // A description may quote what was sent.
  for (const secret of [auth.clientSecret, params.code, params.code_verifier, params.refresh_token])
    if (secret) reason = reason.replaceAll(secret, '[redacted]')
  throw new Error(failure, { cause: new Error(reason) })
}

export function authorizationCodeGrant(code: string, codeVerifier: string, redirectUri: string) {
  if (!code || !codeVerifier || !redirectUri) throw new Error('Incomplete token request')
  return { grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri }
}

export async function refreshTokens(
  endpoint: TokenEndpoint,
  refreshToken: string,
  params?: Record<string, string>,
): Promise<RefreshedTokens> {
  const tokens = toOAuthTokens(
    await requestTokens(
      endpoint,
      { ...params, grant_type: 'refresh_token', refresh_token: refreshToken },
      'Token refresh failed',
    ),
  )
  if (!tokens.accessToken) throw new Error('Token refresh returned no access token')
  return { ...tokens, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? refreshToken }
}

/** An OAuth 2.0 authorization code provider with S256 PKCE. */
export function codeFlowProvider(options: {
  id: string
  clientId: string
  auth: ClientAuthentication
  authorizationEndpoint: string
  tokenEndpoint: string
  /** Set to offer token refresh, with any extra parameters it sends. */
  refresh?: Record<string, string>
  redirectUri?: string
  scopes: readonly string[]
  params?: Record<string, string>
  linkOnly?: boolean
  allowEmailAutoLink?: false
  fetch?: typeof fetch
  readUser: (tokens: OAuthTokens & { accessToken: string }) => Promise<AuthUser>
}): OAuth2Provider {
  const { clientId, auth, refresh } = options
  const endpoint: TokenEndpoint = {
    fetch: (...args) => (options.fetch ?? globalThis.fetch)(...args),
    url: options.tokenEndpoint,
    clientId,
    auth,
  }
  return {
    id: options.id,
    kind: 'oauth2',
    redirectUri: options.redirectUri,
    linkOnly: options.linkOnly,
    allowEmailAutoLink: options.allowEmailAutoLink,
    getAuthorizationUrl(context) {
      return authorizationUrl({
        endpoint: options.authorizationEndpoint,
        clientId,
        context,
        scopes: options.scopes,
        params: options.params,
      })
    },
    async validateCallback({ code, codeVerifier, callbackUri }) {
      const tokens = toOAuthTokens(
        await requestTokens(
          endpoint,
          authorizationCodeGrant(code, codeVerifier, callbackUri),
          'OAuth2 token exchange failed',
        ),
      )
      const { accessToken, tokenType } = tokens
      if (!accessToken || (tokenType && tokenType.toLowerCase() !== 'bearer'))
        throw new Error('OAuth2 token response did not contain a bearer access token')
      return { tokens, user: await options.readUser({ ...tokens, accessToken }) }
    },
    ...(refresh && {
      refreshAccessToken: (refreshToken: string) => refreshTokens(endpoint, refreshToken, refresh),
    }),
  }
}

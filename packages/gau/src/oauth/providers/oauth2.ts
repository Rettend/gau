import type { OAuthClientCredentials } from '../codeFlow'
import type { AuthUser, Built, InferredConfig, OAuth2Provider } from '../index'
import { GauConfigError } from '../../core/errors'
import { codeFlowProvider, readProviderObject, resolveClientAuthentication, secureEndpoint } from '../codeFlow'

export type OAuth2Config = OAuthClientCredentials & {
  id?: string
  clientId: string
  authorizationEndpoint: string
  tokenEndpoint: string
  userinfoEndpoint: string
  /** Map trusted userinfo to a stable provider account ID and profile. Mark email verified only when vouched for. */
  mapProfile: (profile: Readonly<Record<string, unknown>>) => AuthUser | Promise<AuthUser>
  redirectUri?: string
  scopes?: readonly string[]
  params?: Record<string, string>
  linkOnly?: boolean
  allowEmailAutoLink?: false
  fetch?: typeof fetch
}

/** OAuth 2.0 authorization code sign-in with S256 PKCE and a bearer-authenticated userinfo endpoint. */
export function OAuth2<const TId extends string = 'oauth2', const TLinkOnly extends boolean = false>(config: OAuth2Config & InferredConfig<TId, TLinkOnly>): Built<OAuth2Provider<TId>, TLinkOnly>
export function OAuth2(config: OAuth2Config): OAuth2Provider {
  const { clientId, redirectUri, mapProfile } = config
  if (!clientId?.trim() || typeof mapProfile !== 'function') throw new GauConfigError('Invalid OAuth2 configuration')
  const auth = resolveClientAuthentication(config)
  const authorizationEndpoint = secureEndpoint(config.authorizationEndpoint)
  const tokenEndpoint = secureEndpoint(config.tokenEndpoint)
  const userinfoEndpoint = secureEndpoint(config.userinfoEndpoint)
  const request: typeof fetch = (...args) => (config.fetch ?? globalThis.fetch)(...args)
  return codeFlowProvider({
    id: config.id ?? 'oauth2',
    clientId,
    auth,
    refresh: {},
    authorizationEndpoint,
    tokenEndpoint,
    redirectUri,
    scopes: config.scopes ?? [],
    params: config.params,
    linkOnly: config.linkOnly,
    allowEmailAutoLink: config.allowEmailAutoLink,
    fetch: config.fetch,
    async readUser({ accessToken }) {
      const profile = await readProviderObject(
        await request(userinfoEndpoint, {
          headers: { Accept: 'application/json', Authorization: `Bearer ${accessToken}` },
          redirect: 'manual',
        }),
        'OAuth2 userinfo request failed',
      )
      const user = await mapProfile(profile)
      if (typeof user?.id !== 'string' || !user.id.trim()) throw new Error('OAuth2 profile must contain an account ID')
      return user
    },
  })
}

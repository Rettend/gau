import type { OAuthClientCredentials } from '../codeFlow'
import type { Built, InferredConfig, OIDCProvider } from '../index'
import type { OIDCClientConfig } from '../oidc'
import { hex } from '../../shared/hex'
import { authorizationUrl, resolveClientAuthentication } from '../codeFlow'
import { createOIDCClient } from '../oidc'
import { toOAuthTokens } from '../utils'

export type OIDCConfig = OAuthClientCredentials &
  Pick<OIDCClientConfig, 'issuer' | 'clientId' | 'signingAlgorithms' | 'fetch'> & {
    id?: string
    redirectUri?: string
    scopes?: readonly string[]
    params?: Record<string, string>
    linkOnly?: boolean
    allowEmailAutoLink?: false
  }

/** OpenID Connect authorization code sign-in with discovery and a verified ID token. */
export function OIDC<const TId extends string = 'oidc', const TLinkOnly extends boolean = false>(config: OIDCConfig & InferredConfig<TId, TLinkOnly>): Built<OIDCProvider<TId>, TLinkOnly>
export function OIDC(config: OIDCConfig): OIDCProvider {
  const { issuer, clientId, redirectUri, signingAlgorithms, fetch } = config
  const scopes = config.scopes ?? ['openid', 'profile', 'email']
  // The claims each scope asks for, which an issuer may serve only from userinfo.
  const wanted = [...scopes.includes('profile') ? ['name', 'picture'] : [], ...scopes.includes('email') ? ['email'] : []]
  const client = createOIDCClient({
    issuer,
    clientId,
    signingAlgorithms,
    fetch,
    ...resolveClientAuthentication(config),
  })
  return {
    id: config.id ?? 'oidc',
    kind: 'oidc',
    redirectUri,
    linkOnly: config.linkOnly,
    allowEmailAutoLink: config.allowEmailAutoLink,
    refreshAccessToken: client.refreshAccessToken,
    async getAuthorizationUrl(context) {
      if (!context.nonce) throw new Error('Missing OIDC transaction nonce')
      if (!scopes.includes('openid')) throw new Error('OIDC scopes must include openid')
      const metadata = await client.getDiscovery()
      return authorizationUrl({
        endpoint: metadata.authorization_endpoint,
        clientId,
        context,
        scopes,
        params: config.params,
        nonce: context.nonce,
      })
    },
    async validateCallback({ code, codeVerifier, callbackUri, nonce }) {
      if (!nonce) throw new Error('Missing OIDC transaction nonce')
      const data = await client.exchangeAuthorizationCode({ code, codeVerifier, redirectUri: callbackUri })
      const claims = await client.verifyIdToken(data.id_token!, nonce)
      if (typeof data.access_token !== 'string' || !data.access_token) throw new Error('Missing OIDC access token')
      const userinfo = wanted.some((claim) => claims[claim] === undefined) ? await client.fetchUserinfo(data.access_token) : {}
      if (userinfo.sub !== undefined && userinfo.sub !== claims.sub) throw new Error('OIDC userinfo is for a different user')
      const extra: Record<string, unknown> = userinfo.sub === claims.sub ? userinfo : {}
      const profile: Record<string, unknown> = { ...extra, ...claims }
      // email_verified only vouches for the address it came with.
      profile.email_verified = [claims, extra].find((source) => source.email === profile.email && source.email_verified !== undefined)?.email_verified
      // Namespace the subject by the verified issuer, so changing issuer under the same ID can't match another IdP's account.
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([claims.iss, claims.sub])))
      return {
        tokens: toOAuthTokens(data),
        user: {
          id: hex(digest),
          name: typeof profile.name === 'string' ? profile.name : '',
          email: typeof profile.email === 'string' ? profile.email : null,
          emailVerified: typeof profile.email_verified === 'boolean' ? profile.email_verified : null,
          avatar: typeof profile.picture === 'string' ? profile.picture : null,
          raw: profile,
        },
      }
    },
  }
}

import type { Built, InferredConfig, OAuthProviderConfig, OIDCProvider } from '../index'
import type { OIDCClientAuthentication } from '../oidc'
import { hex } from '../../shared/hex'
import { authorizationUrl } from '../codeFlow'
import { createOIDCClient } from '../oidc'

export type ChatGPTConfig = Omit<OAuthProviderConfig, 'clientSecret'> & { clientSecret?: string }

const issuer = 'https://auth.openai.com'
const identityScopes = new Set(['openid', 'profile', 'email'])

/** Website identity sign-in. ChatGPT plan access uses a separate client and authorization flow. */
export function ChatGPT<const TId extends string = 'chatgpt', const TLinkOnly extends boolean = false>(config: ChatGPTConfig & InferredConfig<TId, TLinkOnly>): Built<OIDCProvider<TId>, TLinkOnly>
export function ChatGPT(config: ChatGPTConfig): OIDCProvider {
  const authentication: OIDCClientAuthentication =
    config.clientSecret === undefined
      ? { tokenEndpointAuthMethod: 'none' }
      : { tokenEndpointAuthMethod: 'client_secret_basic', clientSecret: config.clientSecret }
  const client = createOIDCClient({ clientId: config.clientId, issuer, ...authentication })
  return {
    id: config.id ?? 'chatgpt',
    kind: 'oidc',
    redirectUri: config.redirectUri,
    linkOnly: config.linkOnly,
    allowEmailAutoLink: false,
    async getAuthorizationUrl(context) {
      const { state, codeVerifier, nonce } = context
      const callbackUri = config.redirectUri ?? context.callbackUri
      if (!callbackUri || !nonce || !state || !codeVerifier) throw new Error('Missing ChatGPT sign-in transaction')
      const scopes = config.scopes ?? ['openid', 'profile', 'email']
      if (!scopes.includes('openid') || scopes.some((scope) => !identityScopes.has(scope)))
        throw new Error('ChatGPT web sign-in requires openid and supports only identity scopes')
      const metadata = await client.getDiscovery()
      return authorizationUrl({
        endpoint: metadata.authorization_endpoint,
        clientId: config.clientId,
        context: { ...context, callbackUri },
        scopes,
        params: config.params,
        nonce,
      })
    },
    async validateCallback({ code, codeVerifier, callbackUri, nonce }) {
      if (!nonce) throw new Error('Missing ChatGPT transaction nonce')
      const tokens = await client.exchangeAuthorizationCode({
        code,
        codeVerifier,
        redirectUri: config.redirectUri ?? callbackUri,
      })
      const identity = await client.verifyIdToken(tokens.id_token!, nonce)
      // Hash the tuple to avoid delimiter collisions and adapter-specific account ID limits.
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(JSON.stringify([issuer, config.clientId, identity.sub])),
      )
      return {
        tokens: null,
        user: {
          id: hex(digest),
          name: typeof identity.name === 'string' ? identity.name : '',
          email: typeof identity.email === 'string' ? identity.email : null,
          emailVerified: typeof identity.email_verified === 'boolean' ? identity.email_verified : null,
          avatar: typeof identity.picture === 'string' ? identity.picture : null,
          raw: {
            issuer,
            clientId: config.clientId,
            sub: identity.sub,
            name: identity.name,
            email: identity.email,
            email_verified: identity.email_verified,
            picture: identity.picture,
          },
        },
      }
    },
  }
}

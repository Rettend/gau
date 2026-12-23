export { Discord } from './providers/discord'
export { Facebook } from './providers/facebook'
export { GitHub } from './providers/github'
export { Google } from './providers/google'
export { Microsoft } from './providers/microsoft'
export type { MicrosoftConfig } from './providers/microsoft'
export { OAuth2 } from './providers/oauth2'
export type { OAuth2Config } from './providers/oauth2'
export { OIDC } from './providers/oidc'
export type { OIDCConfig } from './providers/oidc'
export { ChatGPT } from './providers/chatgpt'
export type { ChatGPTConfig } from './providers/chatgpt'
export { Steam } from './providers/steam'
export type { SteamConfig } from './providers/steam'

/** Lets a provider factory infer its literal `id` and `linkOnly`. */
export interface InferredConfig<TId extends string, TLinkOnly extends boolean> {
  id?: TId
  linkOnly?: TLinkOnly
}

// NoInfer keeps an expected type, such as createAuth's provider list, from widening the ID.
export type Built<TProvider, TLinkOnly extends boolean> = NoInfer<TProvider & ([TLinkOnly] extends [true] ? { linkOnly: true } : unknown)>

export interface OAuthProviderConfig {
  /** Provider ID, used in routes and stored accounts. Configure a provider twice by giving the second one its own ID. */
  id?: string
  clientId: string
  clientSecret: string
  redirectUri?: string
  scopes?: string[]
  linkOnly?: boolean
  params?: Record<string, string>
}

interface ProviderContext {
  request: Request
  state: string
  /** The server-selected callback URI. */
  callbackUri: string
}

export interface OAuthAuthorizationContext extends ProviderContext {
  codeVerifier: string
  /** Per-request authorization params, such as `prompt`. */
  params?: Record<string, string>
}

export interface OAuthCallbackContext extends ProviderContext {
  code: string
  codeVerifier: string
}

export type OIDCAuthorizationContext = OAuthAuthorizationContext & { nonce: string }
export type OIDCCallbackContext = OAuthCallbackContext & { nonce: string }

export type OpenID2AuthorizationContext = ProviderContext

export interface OpenID2CallbackContext extends ProviderContext {
  url: URL
  /** The `return_to` to expect: `callbackUri` with `state` as its last query parameter. */
  returnTo: string
}

/** Provider tokens. Leave out what the provider did not return. `expiresAt` is in epoch seconds. */
export interface OAuthTokens {
  accessToken?: string | null
  refreshToken?: string | null
  expiresAt?: number | null
  idToken?: string | null
  tokenType?: string | null
  scope?: string | null
}

export interface RefreshedTokens extends OAuthTokens {
  accessToken: string
}

export interface AuthUser {
  id: string
  name: string
  email: string | null
  emailVerified: boolean | null
  avatar: string | null
  raw: Record<string, unknown>
}

export interface OAuthCallbackResult {
  tokens: OAuthTokens
  user: AuthUser
}

export interface OIDCCallbackResult {
  user: AuthUser
  /** Return null for sign-in only, without exposing or persisting upstream tokens. */
  tokens: OAuthTokens | null
}

interface Provider<TId extends string> {
  id: TId
  /** Server-configured callback URL. */
  redirectUri?: string
  linkOnly?: boolean
  /** Prevent email matching from linking accounts, even when linking.byVerifiedEmail is enabled. */
  allowEmailAutoLink?: false
}

interface RefreshableProvider {
  refreshAccessToken?(refreshToken: string): Promise<RefreshedTokens>
}

export interface OAuth2Provider<TId extends string = string> extends Provider<TId>, RefreshableProvider {
  kind: 'oauth2'
  getAuthorizationUrl(context: OAuthAuthorizationContext): Promise<URL>
  validateCallback(context: OAuthCallbackContext): Promise<OAuthCallbackResult>
}

/** Verify a signed ID token and its transaction nonce. */
export interface OIDCProvider<TId extends string = string> extends Provider<TId>, RefreshableProvider {
  kind: 'oidc'
  getAuthorizationUrl(context: OIDCAuthorizationContext): Promise<URL>
  validateCallback(context: OIDCCallbackContext): Promise<OIDCCallbackResult>
}

/** Verify an OpenID 2.0 assertion. It does not issue tokens, and the provider must refuse a second use of the same assertion. */
export interface OpenID2Provider<TId extends string = string> extends Provider<TId> {
  kind: 'openid2'
  getAuthorizationUrl(context: OpenID2AuthorizationContext): Promise<URL>
  validateCallback(context: OpenID2CallbackContext): Promise<{ user: AuthUser }>
}

export type OAuthProvider<TId extends string = string> =
  | OAuth2Provider<TId>
  | OIDCProvider<TId>
  | OpenID2Provider<TId>

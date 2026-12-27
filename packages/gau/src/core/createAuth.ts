import type { SerializeOptions } from 'cookie'
import type { JSONWebKeySet } from 'jose'
import type { AuthHooks } from './hooks'
import type { AnyPlugin, PluginKit, PluginsApi, PluginsClaims, PluginsUser } from './plugins'
import type { AuthProvider } from './providers'
import type { OAuthTokens } from '../oauth'
import type { Account, Adapter, GauServerSession, User } from './types'
import { stringifySetCookie } from 'cookie'
import { DEV } from 'esm-env'
import { hex } from '../shared/hex'
import { AUTH_INTERNALS } from './authInternals'
import {
  cookieName,
  cookiePolicy,
  Cookies,
  DEFAULT_COOKIE_SERIALIZE_OPTIONS,
  parseCookies,
  setSessionEpoch,
  V1_SESSION_COOKIE_NAME,
} from './cookies'
import { ErrorCodes, GauConfigError, GauError } from './errors'
import { RESERVED_AUTH_SEGMENTS } from './handler'
import { prepareJWT } from './jwt'
import { resolveTrustedOrigins } from './origins'
import { composeHooks, pluginUserFields, verifyPluginSession } from './plugins'
import { parseBaseURL } from './publicURL'
import { getSessionTokenFromRequest, isV1Token } from './utils'
import { isEmailProvider } from './providers'

type ProviderId<P> = P extends { id: infer T extends string } ? T : never
export type ProviderIds<T> = T extends { providerMap: ReadonlyMap<infer K extends string, any> } ? K : string
export type SignInProviderIds<T> = T extends { providerMap: ReadonlyMap<any, infer P> }
  ? ProviderId<Exclude<P, { linkOnly: true }>>
  : ProviderIds<T>

export interface LinkingPolicy {
  /** Auto-link only if both the provider and the existing user have verified the same email. Defaults to true. */
  byVerifiedEmail?: boolean
  /** Allow explicit links between accounts with different email addresses. Defaults to true. */
  allowDifferentEmails?: boolean
  /** Overwrite name and image on explicit links instead of only filling missing fields. Defaults to false. */
  updateUserInfoOnLink?: boolean
}

export interface CreateAuthOptions<TProviders extends AuthProvider[], TPlugins extends readonly AnyPlugin[] = []> {
  /** The database adapter to use for storing users and accounts. */
  adapter: Adapter
  /** Make the ID for a new user. Defaults to `crypto.randomUUID()`. The ID must fit your user ID column. */
  generateUserId?: () => string
  /** Authentication providers to support. */
  providers: TProviders
  /** Server plugins, in dependency order. */
  plugins?: TPlugins
  /** Base path for authentication routes (defaults to '/api/auth'). */
  basePath?: string
  /** Public HTTP(S) origin plus an optional deployment prefix, before basePath. Required for email outside development. */
  baseURL?: string
  /** Allow local development behavior, such as email links built from the request URL. Defaults to true in a development build. */
  development?: boolean
  /** Session management options */
  session?: {
    /** Default lifetime in seconds (7 days). Use 0 for sessions that do not expire. */
    ttl?: number
    /** Strategy to use for sessions: 'auto' (default), 'cookie', or 'token'. */
    strategy?: 'auto' | 'cookie' | 'token'
    /**
     * How `GET /session` and framework middleware refresh sessions. Defaults to `{ threshold: 0.5 }`, halfway through the
     * session's lifetime. `false` turns refresh off.
     */
    refresh?: false | RefreshSessionOptions
    /**
     * Accept unexpired gau 1.x sessions, and replace them when they are refreshed. Needs the `jwt.secret` and algorithm
     * that signed them. Defaults to false.
     */
    acceptV1?: boolean
  }
  /** Configuration for JWT signing and verification. */
  jwt?: {
    /** Signing algorithm: 'HS256' (default) or 'ES256'. */
    algorithm?: 'ES256' | 'HS256'
    /**
     * Strong random string of at least 32 bytes (HS256), or a base64url-encoded
     * PKCS#8 P-256 private key (ES256). For rotation, pass [current, ...previous].
     */
    secret?: string | readonly string[]
    /** Issuer claim (iss) for JWTs. */
    iss?: string
    /** Audience claim (aud) for JWTs. */
    aud?: string
  }
  /** Cookie options. SameSite=None requires a nonempty `trustedOrigins` list. */
  cookies?: Partial<SerializeOptions>
  hooks?: AuthHooks
  /**
   * Full origins trusted besides the app's own, such as `https://app.example.com`,
   * `https://app.example.com:8443`, `http://tauri.localhost` or `tauri://localhost`.
   * Trusted origins pass the origin check on POST requests, are accepted as redirect targets,
   * and receive CORS headers. The app's own origin (from baseURL, or the request when unset) is
   * always trusted, as are `http://localhost`, `http://127.0.0.1` and `http://[::1]` on any
   * port in development. Outside development, plain HTTP is only allowed for `http://tauri.localhost`.
   */
  trustedOrigins?: string[]
  /** Additional schemes allowed for redirects, e.g. ['myapp:'] for Tauri deep links. */
  redirectSchemes?: readonly string[]
  /**
   * Accept redirects to `http://127.0.0.1:<port>` and `http://[::1]:<port>` on any port, for desktop and command-line
   * apps that wait for the sign-in on a local port. Defaults to false.
   */
  allowLoopbackRedirects?: boolean
  linking?: LinkingPolicy & {
    /** Configured providers that cannot be unlinked once linked. Does not require enrollment. */
    preventUnlink?: readonly ProviderId<NoInfer<TProviders[number]>>[]
  }
  /** Send CORS headers, including credentials, to `trustedOrigins`. Defaults to true. */
  cors?: boolean
  /**
   * URL to redirect user-facing errors to.
   * Error details passed as query params: ?code=...&message=...&status=...&redirect=...
   *
   * If not set, gau renders its built-in error page for user-facing errors,
   * or returns JSON for API errors.
   *
   * @example
   * errorRedirect: '/auth/error' // Your custom error page
   */
  errorRedirect?: string
}

export interface VerifyJWTOptions {
  /** Issuer to use instead of `jwt.iss`. */
  iss?: string
  /** Audience to use instead of `jwt.aud`. */
  aud?: string | string[]
}

export interface SignJWTOptions extends VerifyJWTOptions {
  /** Subject claim. */
  sub?: string
  /** Lifetime in seconds. Without it, the token has no expiry. */
  ttl?: number
}

export interface IssueSessionOptions {
  /** Custom claims to include in the session JWT. */
  data?: Record<string, unknown>
  /** Time-to-live in seconds (defaults to session.ttl). Use 0 for no expiry. */
  ttl?: number
}

export interface IssueSessionResult {
  /** The raw JWT session token (for Bearer auth or storage). */
  token: string
  /** The session cookie's Set-Cookie header value. */
  cookie: string
  /** Every Set-Cookie header value to send to a browser, including the session cookie. */
  cookies: string[]
  /** The cookie name used by gau. */
  cookieName: string
  /** The cookie's Max-Age in seconds. A session without expiry uses 400 days, the longest browsers keep a cookie. */
  maxAge: number
}

export interface RefreshSessionOptions {
  /** Override the original lifetime for the new token. */
  ttl?: number
  /**
   * Only refresh if past this fraction of TTL (0-1).
   * Example: 0.5 means only refresh if session is past 50% of its lifetime.
   */
  threshold?: number
}

export interface RefreshSessionResult extends IssueSessionResult {
  /**
   * How the original token was provided.
   * - 'cookie': Token was extracted from the Cookie header
   * - 'bearer': Token was extracted from Authorization: Bearer header
   * - 'token': A raw token string was passed directly
   */
  source: 'cookie' | 'bearer' | 'token'
}

export type Auth<
  TProviders extends AuthProvider[] = AuthProvider[],
  TPlugins extends readonly AnyPlugin[] = readonly AnyPlugin[],
> = CoreAuth<TProviders, TPlugins> & PluginsApi<TPlugins>

type Resolved<T> = T extends (...args: any[]) => unknown ? T : {
  readonly [K in keyof T]: K extends '$types' ? T[K] : Resolved<T[K]>
}

type CoreAuth<TProviders extends AuthProvider[], TPlugins extends readonly AnyPlugin[]> = {
  readonly adapter: Adapter
  /** Unlink the user's account for a provider. Throws a GauError if `linking.preventUnlink` lists it or it's their last login. */
  unlinkAccount(userId: string, providerId: ProviderId<TProviders[number]> | (string & {})): Promise<void>
  readonly providerMap: ReadonlyMap<ProviderId<TProviders[number]>, Resolved<TProviders[number]>>
  readonly plugins: Resolved<TPlugins>
  readonly basePath: string
  readonly baseURL?: string
  readonly cookieOptions: Readonly<SerializeOptions>
  readonly session: {
    readonly ttl: number
    readonly strategy: 'auto' | 'cookie' | 'token'
    readonly refresh: false | Readonly<RefreshSessionOptions & { threshold: number }>
    readonly acceptV1: boolean
  }
  /** Public verification keys, available only with ES256. */
  getJWKS?: () => Promise<JSONWebKeySet>
  readonly hooks: Readonly<AuthHooks>
  /**
   * Sign an application JWT with a key derived from the secret, separate from session keys. Only verifyJWT on an
   * instance with the same secret can verify it.
   */
  signJWT: <U extends Record<string, unknown>>(payload: U, options?: SignJWTOptions) => Promise<string>
  /** Verify a JWT made by signJWT. Returns null for session tokens; use validateSession for those. */
  verifyJWT: <U = Record<string, unknown>>(token: string, options?: VerifyJWTOptions) => Promise<U | null>
  validateSession: (token: string) => Promise<GauServerSession<PluginsClaims<TPlugins>, PluginsUser<TPlugins>> | null>
  /** Invalidate all sessions for a user. Returns false if the user doesn't exist. */
  revokeSessions: (userId: string) => Promise<boolean>
  /**
   * Issue a session for a user, returning both the token and a Set-Cookie header.
   * Useful for guest login, invite redemption, admin impersonation, etc.
   * Throws a `USER_NOT_FOUND` GauError if the user doesn't exist.
   */
  issueSession: (userId: string, options?: IssueSessionOptions) => Promise<IssueSessionResult>
  /**
   * Refresh an existing session, issuing a new token with extended TTL.
   * Preserves custom claims from the original token.
   *
   * @param tokenOrRequest - The existing session token, or a Request to extract the token from
   * @param options.ttl - Override the original lifetime for the new token
   * @param options.threshold - Only refresh if past this fraction of TTL (0-1).
   *   When set, returns null if below threshold.
   *   Example: 0.5 means only refresh if session is past 50% of its lifetime.
   * @returns The refreshed session with source info, or null if invalid/expired/below threshold
   */
  refreshSession: (tokenOrRequest: string | Request, options?: RefreshSessionOptions) => Promise<RefreshSessionResult | null>
  /**
   * Get a valid access token for a linked provider. A token that expires within 60 seconds is refreshed first when the
   * provider supports it, and rotated tokens are saved. Concurrent calls for the same user and provider share one refresh.
   * Returns null when the user has no usable token.
   */
  getAccessToken(userId: string, providerId: ProviderId<TProviders[number]>): Promise<{ accessToken: string, expiresAt: number | null } | null>
  readonly trustedOrigins: readonly string[]
  readonly redirectSchemes: readonly string[]
  readonly allowLoopbackRedirects: boolean
  readonly linking: Readonly<Required<LinkingPolicy> & { preventUnlink: readonly string[] }>
  readonly development: boolean
  readonly cors: boolean
  readonly errorRedirect?: string
}

const requiredAdapterMembers = ['verification', 'createUserWithAccount', 'commitSignIn', 'unlinkAccount', 'rotateAccount', 'incrementSessionVersion'] as const

const SESSION_TYPE = 'gau:session'
/** Cookie Max-Age for sessions without expiry: 400 days, the longest browsers keep a cookie. */
const NO_EXPIRY_MAX_AGE = 400 * 24 * 60 * 60
const CUSTOM_TYPE = 'gau:custom'
/** Refresh access tokens this many seconds before they expire. */
const ACCESS_TOKEN_REFRESH_MARGIN = 60

interface SessionClaims extends Record<string, unknown> {
  sub: string
  iat: number
  exp?: number
}

function isTTL(ttl: unknown): ttl is number {
  return Number.isSafeInteger(ttl) && (ttl as number) >= 0
}

function checkTTL(ttl: unknown): void {
  if (!isTTL(ttl))
    throw new TypeError('ttl must be a whole number of seconds, or 0 for no expiry.')
}

function resolveSessionRefresh(refresh: false | RefreshSessionOptions = {}): Auth['session']['refresh'] {
  if (refresh === false)
    return false
  if (!refresh || typeof refresh !== 'object')
    throw new GauConfigError('session.refresh must be false or an object.')
  const { threshold = 0.5, ttl } = refresh
  if (typeof threshold !== 'number' || !(threshold >= 0 && threshold < 1))
    throw new GauConfigError('session.refresh.threshold must be a number from 0 up to, but not including, 1.')
  if (ttl !== undefined && !isTTL(ttl))
    throw new GauConfigError('session.refresh.ttl must be a whole number of seconds, or 0 for no expiry.')
  return ttl === undefined ? { threshold } : { threshold, ttl }
}

function validatePlugins(plugins: readonly AnyPlugin[], providers: ReadonlyMap<string, AuthProvider>): void {
  const seen = new Set<string>()
  for (const { id, requires = [], routes = [] } of plugins) {
    if (!/^[a-z][a-zA-Z0-9]*$/.test(id)) throw new GauConfigError(`Plugin "${id}" must have a camelCase ID.`)
    if (seen.has(id)) throw new GauConfigError(`Plugin "${id}" is configured more than once.`)
    if (providers.has(id)) throw new GauConfigError(`Plugin "${id}" conflicts with a configured provider.`)
    if (RESERVED_AUTH_SEGMENTS.includes(id)) throw new GauConfigError(`Plugin "${id}" uses a reserved route segment.`)
    for (const dependency of requires) {
      if (!seen.has(dependency))
        throw new GauConfigError(`Plugin "${id}" requires "${dependency}" to appear earlier in plugins.`)
    }
    seen.add(id)
    const routeKeys = new Set<string>()
    for (const { method, path } of routes) {
      if (!/^(\/[a-z0-9][a-z0-9-]*)+$/.test(path))
        throw new GauConfigError(
          `Plugin "${id}" has an invalid route path "${path}". Use a lowercase path without parameters.`,
        )
      const key = `${method} ${path}`
      if (routeKeys.has(key)) throw new GauConfigError(`Plugin "${id}" defines route "${key}" more than once.`)
      routeKeys.add(key)
    }
  }
}

// Without a bundler, esm-env reports development for every NODE_ENV except production, including "staging".
function isDevelopmentBuild(): boolean {
  const nodeEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NODE_ENV
  return !!DEV && (nodeEnv === undefined || nodeEnv === 'development')
}

export function createAuth<const TProviders extends AuthProvider[], const TPlugins extends readonly AnyPlugin[] = []>({
  adapter,
  generateUserId = () => crypto.randomUUID(),
  providers,
  plugins = [] as unknown as TPlugins,
  basePath = '/api/auth',
  baseURL,
  development = isDevelopmentBuild(),
  jwt: jwtConfig = {},
  session: sessionConfig = {},
  cookies: cookieConfig = {},
  hooks = {},
  trustedOrigins: trustedOriginsConfig = [],
  redirectSchemes = [],
  allowLoopbackRedirects = false,
  linking = {},
  cors = true,
  errorRedirect,
}: CreateAuthOptions<TProviders, TPlugins>): Auth<TProviders, TPlugins> {
  const { algorithm = 'HS256', secret, iss, aud } = jwtConfig
  const { ttl: defaultTTL = 3600 * 24 * 7 } = sessionConfig
  if (!isTTL(defaultTTL))
    throw new GauConfigError('session.ttl must be a whole number of seconds, or 0 for no expiry.')
  const cookieOptions = { ...DEFAULT_COOKIE_SERIALIZE_OPTIONS, ...cookieConfig, secure: cookieConfig.secure }

  const sessionStrategy: 'auto' | 'cookie' | 'token' = sessionConfig.strategy ?? 'auto'
  if (!['auto', 'cookie', 'token'].includes(sessionStrategy))
    throw new GauConfigError('session.strategy must be auto, cookie or token.')
  const sessionRefresh = resolveSessionRefresh(sessionConfig.refresh)
  const acceptV1 = sessionConfig.acceptV1 === true

  const publicURL = baseURL === undefined ? undefined : parseBaseURL(baseURL)
  for (const provider of providers) {
    if (!/^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*$/.test(provider.id))
      throw new GauConfigError('Provider IDs must be safe URL path segments.')
    if (provider.kind === 'email') continue
    if (RESERVED_AUTH_SEGMENTS.includes(provider.id))
      throw new GauConfigError(`Provider "${provider.id}" uses a reserved route segment.`)
  }
  const providerMap = new Map(providers.map((p) => [p.id, p]))
  const email = providers.find(isEmailProvider)
  if (email) {
    if (!publicURL && !development)
      throw new GauConfigError(
        'Set baseURL to your public HTTP(S) URL in createAuth() when using email outside development.',
      )
    const { getClientAddress, total } = email.config.rateLimit ?? {}
    if (!getClientAddress && !total && !development)
      throw new GauConfigError(
        'Set rateLimit.getClientAddress in Email() to limit emails per visitor, or rateLimit.total to limit them for the whole app.',
      )
  }
  const missing = requiredAdapterMembers.filter((member) => !adapter[member])
  if (providers.length && missing.length)
    throw new GauConfigError(`The adapter must implement ${missing.join(', ')}.`)
  const hasSecret = !!secret?.length
  if (providers.length && !hasSecret) throw new GauConfigError('Set jwt.secret in createAuth().')
  if (providerMap.size !== providers.length) throw new GauConfigError('Provider IDs must be unique.')
  const { preventUnlink = [] } = linking
  if (preventUnlink.some((id) => !providerMap.has(id)))
    throw new GauConfigError('linking.preventUnlink must contain only configured provider IDs.')
  const requiredProviderIds = new Set<string>(preventUnlink)
  const signing = prepareJWT(secret, algorithm)
  const applicationSigning = signing.hmacRing(CUSTOM_TYPE)
  const claims = { iss, aud }

  let verificationKey: Promise<CryptoKey> | undefined
  async function hashVerification(value: string): Promise<string> {
    verificationKey ??= signing.deriveKey('gau:email')
    return hex(await crypto.subtle.sign('HMAC', await verificationKey, new TextEncoder().encode(value)))
  }

  const trustedOrigins = resolveTrustedOrigins(trustedOriginsConfig, development)
  if (cookiePolicy({ cookieOptions, development: false }).sameSite === 'none' && (!cors || !trustedOrigins.length))
    throw new GauConfigError("cookies.sameSite: 'none' requires CORS and a nonempty trustedOrigins list.")

  validatePlugins(plugins, providerMap)

  const pluginKit: PluginKit = {
    mintSession,
    signer(purpose) {
      if (!hasSecret) throw new GauConfigError(`Plugin signer "${purpose}" requires jwt.secret.`)
      const ring = signing.hmacRing(purpose)
      return {
        sign: payload => ring.sign({ ...payload, ...claims, typ: purpose }, claims),
        async verify<T extends Record<string, unknown>>(token: string) {
          const payload = await ring.verify<T & { typ: string }>(token, claims)
          return payload?.typ === purpose ? payload : null
        },
      }
    },
  }

  async function signJWT<U extends Record<string, unknown>>(
    payload: U,
    { iss = claims.iss, aud = claims.aud, sub, ttl }: SignJWTOptions = {},
  ): Promise<string> {
    return applicationSigning.sign({ ...payload, typ: CUSTOM_TYPE }, { iss, aud, sub, ttl })
  }

  async function verifyJWT<U = Record<string, unknown>>(
    token: string,
    { iss = claims.iss, aud = claims.aud }: VerifyJWTOptions = {},
  ): Promise<U | null> {
    const payload = await applicationSigning.verify<Record<string, unknown>>(token, { iss, aud })
    return payload?.typ === CUSTOM_TYPE ? (payload as U) : null
  }

  function pluginExpiry(data: Readonly<Record<string, unknown>>): number {
    let earliest = Infinity
    for (const plugin of plugins) {
      try {
        const cap = plugin.session?.maxExpiry?.(data)
        if (cap === undefined) continue
        if (!Number.isFinite(cap))
          throw new TypeError('Expected a finite expiry timestamp.')
        earliest = Math.min(earliest, cap)
      }
      catch (cause) {
        throw new GauError(ErrorCodes.INTERNAL_ERROR, { cause })
      }
    }
    return earliest
  }

  /** A failed check says nothing about the session, so it must not look like an invalid one. */
  async function checkSession<T>(check: () => Promise<T>): Promise<T> {
    try {
      return await check()
    } catch (cause) {
      throw new GauError(ErrorCodes.SESSION_VALIDATION_FAILED, { cause })
    }
  }

  async function readSessionClaims(token: string): Promise<SessionClaims | null> {
    let payload = await signing.verify<SessionClaims>(token, claims)
    if (!payload && acceptV1) {
      const v1 = await signing.verifyWithoutKid<SessionClaims>(token, claims)
      // 1.x sessions have no type or session version, and impersonation doesn't carry over.
      if (v1 && !['typ', 'sessionVersion', 'impersonatedBy'].some((claim) => claim in v1))
        payload = { ...v1, typ: SESSION_TYPE, sessionVersion: 0 }
    }
    if (
      payload?.typ !== SESSION_TYPE ||
      typeof payload.sub !== 'string' ||
      !payload.sub ||
      !Number.isFinite(payload.iat)
    )
      return null
    return pluginExpiry(payload) > Math.floor(Date.now() / 1000) ? payload : null
  }

  async function mintSession({ id, sessionVersion }: Pick<User, 'id' | 'sessionVersion'>, { data = {}, ttl = defaultTTL }: IssueSessionOptions = {}) {
    checkTTL(ttl)
    const iat = Math.floor(Date.now() / 1000)
    const deadline = Math.min(ttl > 0 ? iat + ttl : Infinity, pluginExpiry(data))
    const exp = deadline === Infinity ? undefined : deadline
    const maxAge = exp === undefined ? NO_EXPIRY_MAX_AGE : Math.max(0, exp - iat)
    const token = await signing.sign({
      ...data, typ: SESSION_TYPE, sub: id, sessionVersion, iat, exp, iss, aud,
    }, claims)
    return { token, maxAge }
  }

  async function issueForVersion(userId: string, version: User['sessionVersion'], data: Record<string, unknown>, ttl: number): Promise<IssueSessionResult> {
    const { token, maxAge } = await mintSession({ id: userId, sessionVersion: version }, { data, ttl })
    const name = cookieName(auth, 'session')
    const options = cookiePolicy(auth, 'session')
    const cookie = stringifySetCookie({ ...options, name, value: token, maxAge }, options)
    return { token, maxAge, cookieName: name, cookie, cookies: [cookie] }
  }

  async function issueSession(userId: string, { data = {}, ttl = defaultTTL }: IssueSessionOptions = {}): Promise<IssueSessionResult> {
    const user = await adapter.getUser(userId)
    if (!user) throw new GauError(ErrorCodes.USER_NOT_FOUND)
    const issued = await issueForVersion(userId, user.sessionVersion, data, ttl)
    const epoch = new Cookies(new Map(), cookiePolicy(auth))
    setSessionEpoch(auth, epoch, issued)
    return { ...issued, cookies: [issued.cookie, ...epoch.toArray()] }
  }

  async function revokeSessions(userId: string): Promise<boolean> {
    return adapter.incrementSessionVersion(userId)
  }

  async function refreshSession(
    tokenOrRequest: string | Request,
    options: RefreshSessionOptions = {},
  ): Promise<RefreshSessionResult | null> {
    if (options.ttl !== undefined) checkTTL(options.ttl)
    return checkSession(() => renewSession(tokenOrRequest, options))
  }

  async function renewSession(
    tokenOrRequest: string | Request,
    options: RefreshSessionOptions,
  ): Promise<RefreshSessionResult | null> {
    let token: string | undefined
    let source: RefreshSessionResult['source']
    let requestCookies: Map<string, string> | undefined

    if (typeof tokenOrRequest === 'string') {
      token = tokenOrRequest
      source = 'token'
    }
    else {
      const extracted = getSessionTokenFromRequest(tokenOrRequest, auth)
      if (!extracted.token || !extracted.source)
        return null
      token = extracted.token
      source = extracted.source
      if (source === 'cookie') requestCookies = parseCookies(tokenOrRequest.headers.get('Cookie'))
    }

    const payload = await readSessionClaims(token)
    if (!payload)
      return null

    const { iat, exp, sub, typ, sessionVersion, iss, aud, nbf, jti, ...customClaims } = payload
    const lifetime = exp === undefined ? 0 : exp - iat
    const ttl = options.ttl ?? lifetime
    const { threshold } = options
    // A 1.x session is always due, and so is one that isn't in the session cookie.
    const due = isV1Token(token) || (requestCookies && requestCookies.get(cookieName(auth, 'session')) !== token)
    if (!due && threshold != null && ((exp === undefined && options.ttl == null)
      || (threshold > 0 && threshold < 1 && Math.floor(Date.now() / 1000) - iat < (lifetime || ttl) * threshold)))
      return null

    const user = await adapter.getUser(sub)
    if (!user || user.sessionVersion !== sessionVersion || !await verifyPluginSession(plugins, Object.freeze({ ...payload }), auth as Auth))
      return null
    const now = Math.floor(Date.now() / 1000)
    if ((exp !== undefined && exp <= now) || pluginExpiry(payload) <= now) return null

    if (requestCookies)
      customClaims.refreshEpoch = requestCookies.get(cookieName(auth, 'session-epoch')) ?? ''
    // Use the verified snapshot so a concurrent revocation cannot mint a token at the new version.
    const result = await issueForVersion(sub, user.sessionVersion, customClaims, ttl)
    if (requestCookies?.get(V1_SESSION_COOKIE_NAME) === token && result.cookieName !== V1_SESSION_COOKIE_NAME) {
      const expired = new Cookies(new Map(), cookiePolicy(auth))
      expired.delete(V1_SESSION_COOKIE_NAME)
      result.cookies.push(...expired.toArray())
    }
    return { ...result, source }
  }

  function validateSession(token: string): Promise<GauServerSession<PluginsClaims<TPlugins>, PluginsUser<TPlugins>> | null> {
    return checkSession(() => readSession(token))
  }

  async function readSession(token: string): Promise<GauServerSession<PluginsClaims<TPlugins>, PluginsUser<TPlugins>> | null> {
    const payload = await readSessionClaims(token)
    if (!payload)
      return null

    const userAndAccounts = await adapter.getUserAndAccounts(payload.sub)
    if (!userAndAccounts)
      return null

    const { user, accounts } = userAndAccounts
    if (user.sessionVersion !== payload.sessionVersion || !await verifyPluginSession(plugins, Object.freeze({ ...payload }), auth as Auth))
      return null
    const { id: _, ...session } = payload
    return {
      user: { ...user, ...pluginUserFields(plugins, user) },
      session,
      accounts,
    } as unknown as GauServerSession<PluginsClaims<TPlugins>, PluginsUser<TPlugins>>
  }

  const accessTokenRequests = new Map<string, Promise<{ accessToken: string, expiresAt: number | null } | null>>()

  async function linkedAccount(userId: string, providerId: string) {
    const matches = (await adapter.getAccounts(userId)).filter(account => account.provider === providerId)
    return matches.length === 1 && matches[0]?.userId === userId ? matches[0] : null
  }

  function usableToken(account: Account | null) {
    if (!account?.accessToken || (account.expiresAt != null && !(account.expiresAt > Math.floor(Date.now() / 1000))))
      return null
    return { accessToken: account.accessToken, expiresAt: account.expiresAt ?? null }
  }

  async function getAccessToken(userId: string, providerId: string) {
    const provider = providerMap.get(providerId)
    if (!provider || isEmailProvider(provider) || provider.kind === 'openid2')
      return null
    const account = await linkedAccount(userId, providerId)
    if (!account?.accessToken) return null
    if (account.expiresAt == null || account.expiresAt > Math.floor(Date.now() / 1000) + ACCESS_TOKEN_REFRESH_MARGIN
      || !account.refreshToken || !provider.refreshAccessToken)
      return usableToken(account)

    const key = JSON.stringify([userId, providerId, account.providerAccountId, account.accessToken, account.refreshToken, account.expiresAt])
    let pending = accessTokenRequests.get(key)
    if (!pending) {
      pending = rotateToken(account, () => provider.refreshAccessToken!(account.refreshToken!))
        .finally(() => accessTokenRequests.delete(key))
      accessTokenRequests.set(key, pending)
    }
    const token = await pending
    return token && { ...token }
  }

  async function rotateToken(account: Account, refresh: () => Promise<OAuthTokens>) {
    try {
      const refreshed = await refresh()
      if (refreshed.accessToken) {
        const updated = {
          ...account,
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken ?? account.refreshToken,
          expiresAt: refreshed.expiresAt ?? null,
          idToken: refreshed.idToken ?? account.idToken ?? null,
          tokenType: refreshed.tokenType ?? account.tokenType ?? null,
          scope: refreshed.scope ?? account.scope ?? null,
        }
        await adapter.rotateAccount(account, updated)
      }
    }
    catch {
      // Only a still-linked, unexpired credential from storage can be used after failure.
    }
    const current = await linkedAccount(account.userId, account.provider)
    return current?.providerAccountId === account.providerAccountId ? usableToken(current) : null
  }

  async function unlinkAccount(userId: string, providerId: string): Promise<void> {
    const [account, other] = (await adapter.getAccounts(userId)).filter(candidate => candidate.provider === providerId)
    if (!account)
      throw new GauError(ErrorCodes.ACCOUNT_NOT_LINKED)
    if (other)
      throw new GauError(ErrorCodes.INVALID_REQUEST, 'More than one account is linked to this provider.')
    if (requiredProviderIds.has(providerId))
      throw new GauError(ErrorCodes.CANNOT_UNLINK_REQUIRED_PROVIDER)
    const loginProviders = [...providerMap.values()].filter(provider => !provider.linkOnly).map(provider => provider.id)
    const result = await adapter.unlinkAccount({ userId, provider: providerId, providerAccountId: account.providerAccountId, loginProviders })
    if (result === 'not_found')
      throw new GauError(ErrorCodes.ACCOUNT_NOT_LINKED)
    if (result === 'last_account')
      throw new GauError(ErrorCodes.CANNOT_UNLINK_LAST_ACCOUNT)
    if (result === 'last_login')
      throw new GauError(ErrorCodes.CANNOT_UNLINK_LAST_LOGIN)
  }

  const auth: CoreAuth<TProviders, TPlugins> = {
    adapter,
    unlinkAccount,
    providerMap: providerMap as unknown as ReadonlyMap<ProviderId<TProviders[number]>, Resolved<TProviders[number]>>,
    plugins: plugins as Resolved<TPlugins>,
    basePath,
    baseURL: publicURL,
    cookieOptions,
    session: { ttl: defaultTTL, strategy: sessionStrategy, refresh: sessionRefresh, acceptV1 },
    getJWKS: algorithm === 'ES256' && hasSecret ? signing.jwks : undefined,
    hooks: composeHooks([...plugins.map((plugin) => plugin.hooks), hooks]),
    signJWT,
    verifyJWT,
    validateSession,
    issueSession,
    refreshSession,
    revokeSessions,
    getAccessToken,
    trustedOrigins,
    redirectSchemes,
    allowLoopbackRedirects,
    linking: {
      preventUnlink,
      byVerifiedEmail: linking.byVerifiedEmail ?? true,
      allowDifferentEmails: linking.allowDifferentEmails ?? true,
      updateUserInfoOnLink: linking.updateUserInfoOnLink ?? false,
    },
    development,
    cors,
    errorRedirect,
  }
  Object.assign(auth, {
    [AUTH_INTERNALS]: {
      kit: pluginKit,
      hashVerification,
      generateUserId,
      oauthTransactions: hasSecret ? pluginKit.signer('gau:oauth-transaction') : undefined,
    },
  })
  for (const plugin of plugins) {
    const members = plugin.init?.({ auth: auth as Auth, kit: pluginKit })
    if (members === undefined) continue
    if (!members || typeof members !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(members)))
      throw new GauConfigError(`Plugin "${plugin.id}" init must return a plain object or undefined.`)
    for (const key of Reflect.ownKeys(members)) {
      if (key in auth)
        throw new GauConfigError(`Plugin "${plugin.id}" adds "${String(key)}", which already exists on auth.`)
    }
    Object.assign(auth, members)
  }
  return auth as Auth<TProviders, TPlugins>
}

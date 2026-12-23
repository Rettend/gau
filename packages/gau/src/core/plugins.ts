import type { Cookies } from './cookies'
import type { Auth } from './createAuth'
import type { AuthHooks, CreateUserFields } from './hooks'
import type { GauServerSession, User } from './types'
import { ErrorCodes, GauError } from './errors'

type Awaitable<T> = T | Promise<T>

/** Type-only description of what a plugin adds. Never present at runtime. */
export interface PluginTypes {
  api?: object
  user?: object
  /** Client fields returned by session.toClient. */
  session?: object
  /** Verified claims present on the server, before client projection. */
  claims?: object
  client?: { state?: object, actions?: object }
}

type Part<T, K extends PropertyKey> = T extends Record<K, infer V extends object> ? V : {}
type IfOptional<T, K extends PropertyKey, Yes, No = never> = {} extends Part<T, K> ? Yes : No

interface PluginMembers<TId extends string, T extends PluginTypes> {
  readonly id: TId
  /** IDs of plugins that must appear earlier in the list. */
  readonly requires?: readonly string[]
  /** Runs once per createAuth, in plugin order. Returned members are merged onto auth. */
  init?: (context: PluginInitContext) => Part<T, 'api'> | IfOptional<T, 'api', void>
  /** Plugin hooks run before the application's hooks. */
  hooks?: AuthHooks
  /** Mounted at `${basePath}/${id}${path}`. */
  routes?: readonly PluginRoute[]
  /** Derive user fields from the stored user. Must be synchronous and pure. */
  user?: (user: User) => Part<T, 'user'>
  session?: PluginSession<T> & IfOptional<T, 'session', unknown, Required<Pick<PluginSession<T>, 'toClient'>>>
  /** Type-only. Never set this at runtime. */
  readonly $types?: T
}

interface PluginSession<T extends PluginTypes> {
  /** Copy client-safe fields from verified claims. Other claims stay on the server. */
  toClient?: (claims: Readonly<Record<string, unknown>>) => Part<T, 'session'>
  /** Latest allowed expiry in epoch seconds, or undefined for no cap. */
  maxExpiry?: (claims: Readonly<Record<string, unknown>>) => number | undefined
  /**
   * Return false to stop the session from changing the user's sign-in methods: linking or unlinking
   * them, and signing out everywhere (`POST /signout?everywhere=true`). A throw also refuses.
   * Server-side `auth.revokeSessions()` is not affected.
   */
  canChangeLogins?: (claims: Readonly<Record<string, unknown>>) => boolean
  /**
   * Check a session after its signature and version, on every validation and refresh.
   * Return false to end it. A throw refuses this request with a server error and keeps the session.
   * Return true without I/O for sessions the plugin doesn't own.
   */
  verify?: (claims: Readonly<Record<string, unknown>>, context: { auth: Auth }) => Awaitable<boolean>
}

type ProducerOf<T> =
  | IfOptional<T, 'api', never, 'init'>
  | IfOptional<T, 'user', never, 'user'>
  | IfOptional<T, 'session', never, 'session'>

/** `init`, `user` and `session.toClient` are required when `T` declares the fields they return. */
export type GauPlugin<TId extends string = string, T extends PluginTypes = {}> =
  PluginMembers<TId, T> & Required<Pick<PluginMembers<TId, T>, ProducerOf<T>>>

export type AnyPlugin = GauPlugin<string, any>

export interface PluginInitContext {
  /** The auth being built, including APIs from earlier plugins. */
  auth: Auth
  kit: PluginKit
}

export interface PluginKit {
  /** Sign a session for a user snapshot without reading the database. Applies plugin expiry caps. */
  mintSession: (
    user: Pick<User, 'id' | 'sessionVersion'>,
    options?: { data?: Record<string, unknown>, ttl?: number },
  ) => Promise<{ token: string, maxAge: number }>
  /** Create a purpose-bound HMAC signer. Requires jwt.secret. */
  signer: (purpose: `${string}:${string}`) => PluginSigner
}

export interface PluginSigner {
  /** Adds typ. Set exp in the payload to expire the token. */
  sign: (payload: Record<string, unknown>) => Promise<string>
  /** Null for an invalid or expired token, or a different purpose. */
  verify: <T extends Record<string, unknown>>(token: string) => Promise<(T & { typ: string }) | null>
}

export interface PluginRoute {
  method: 'GET' | 'POST'
  /** Exact path below the plugin prefix, such as '/start'. GET must be safe and idempotent. */
  path: `/${string}`
  handler: (context: PluginRouteContext) => Awaitable<Response>
}

export interface PluginRouteContext {
  /** The request's session, or null when signed out. Read once, on first use. */
  getServerSession: () => Promise<GauServerSession | null>
  request: Request
  url: URL
  /** The auth instance serving this request. */
  auth: Auth
  /** Staged cookies, applied only when the handler returns a response. */
  cookies: Cookies
  kit: PluginKit
}

type TypesOf<P> = P extends { readonly $types?: infer T } ? NonNullable<T> : never
type ReadField<T, K extends PropertyKey> = T extends Record<K, infer V extends object> ? V : never
type Field<P, K extends keyof PluginTypes> = ReadField<TypesOf<P>, K>
type UnionToIntersection<U> =
  (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never
type MergeAll<U> = [U] extends [never] ? {} : UnionToIntersection<U>
type Known<P extends readonly AnyPlugin[], R> = number extends P['length'] ? {} : R & {}

export type PluginsApi<P extends readonly AnyPlugin[]> = Known<P, MergeAll<Field<P[number], 'api'>>>
export type PluginsUser<P extends readonly AnyPlugin[]> = Known<P, MergeAll<Field<P[number], 'user'>>>
export type PluginsSession<P extends readonly AnyPlugin[]> = Known<P, MergeAll<Field<P[number], 'session'>>>
export type PluginsClaims<P extends readonly AnyPlugin[]> = Known<P, MergeAll<Field<P[number], 'claims'>>>

const coreUserFields = ['id', 'name', 'email', 'emailVerified', 'image', 'role', 'sessionVersion']

export function pluginUserFields(plugins: readonly AnyPlugin[], user: User): Record<string, unknown> {
  let fields: Record<string, unknown> = {}
  for (const plugin of plugins) {
    if (plugin.user) {
      try {
        fields = { ...fields, ...plugin.user({ ...user }) }
      }
      catch (cause) {
        throw new GauError(ErrorCodes.INTERNAL_ERROR, { cause: new Error(`Plugin "${plugin.id}" could not derive user fields.`, { cause }) })
      }
    }
  }
  for (const key of coreUserFields)
    delete fields[key]
  return fields
}

export function pluginSessionFields(plugins: readonly AnyPlugin[], claims: Readonly<Record<string, unknown>>): Record<string, unknown> {
  let fields: Record<string, unknown> = {}
  for (const plugin of plugins) {
    if (plugin.session?.toClient) {
      try {
        fields = { ...fields, ...plugin.session.toClient(claims) }
      }
      catch (cause) {
        throw new GauError(ErrorCodes.INTERNAL_ERROR, { cause })
      }
    }
  }
  for (const key of ['sub', 'iat', 'exp', 'id'])
    delete fields[key]
  return fields
}

export function canChangeLogins(plugins: readonly AnyPlugin[], session: GauServerSession | null): boolean {
  const claims = Object.freeze({ ...session?.session })
  for (const plugin of plugins) {
    const check = plugin.session?.canChangeLogins
    if (!check) continue
    try {
      if (check(claims) !== true) return false
    }
    catch {
      return false
    }
  }
  return true
}

/** Refuse when a plugin restricts the session from adding or removing sign-in methods or signing out everywhere. */
export function assertCanChangeLogins(plugins: readonly AnyPlugin[], session: GauServerSession | null): void {
  if (!canChangeLogins(plugins, session))
    throw new GauError(ErrorCodes.LINKING_NOT_ALLOWED, 'This session cannot add or remove sign-in methods or sign out everywhere.')
}

export async function verifyPluginSession(plugins: readonly AnyPlugin[], claims: Readonly<Record<string, unknown>>, auth: Auth): Promise<boolean> {
  for (const plugin of plugins) {
    const verify = plugin.session?.verify
    if (verify && (await verify(claims, { auth })) !== true) return false
  }
  return true
}

async function runObservers<C, R>(observers: readonly ((context: C) => Awaitable<R>)[], context: C): Promise<R | undefined> {
  let failure: { cause: unknown } | undefined
  let result: R | undefined
  for (const observer of observers) {
    try {
      const value = await observer(context)
      result ??= value
    }
    catch (cause) {
      failure ??= { cause }
    }
  }
  if (failure) throw failure.cause
  return result
}

/** Runs hooks in order until one returns a final result. */
function untilFinal<C, R>(
  hooks: readonly ((context: C) => Awaitable<R>)[],
  isFinal: (result: R) => boolean | undefined,
) {
  return async (context: C): Promise<R | undefined> => {
    for (const hook of hooks) {
      const result = await hook(context)
      if (isFinal(result)) return result
    }
  }
}

export function composeHooks(layers: readonly (AuthHooks | undefined)[]): AuthHooks {
  function collect<K extends keyof AuthHooks>(key: K): NonNullable<AuthHooks[K]>[] {
    return layers.flatMap(layer => {
      const hook = layer?.[key]
      return hook ? [hook] : []
    })
  }

  const hooks: AuthHooks = {}
  const exchanges = collect('onOAuthExchange')
  const signInGuards = collect('onBeforeSignIn')
  const linkGuards = collect('onBeforeLinkAccount')
  if (exchanges.length) hooks.onOAuthExchange = untilFinal(exchanges, (result) => result?.handled)
  if (signInGuards.length) hooks.onBeforeSignIn = untilFinal(signInGuards, (result) => result?.allow === false)
  if (linkGuards.length) hooks.onBeforeLinkAccount = untilFinal(linkGuards, (result) => result?.allow === false)

  const mappers = collect('mapExternalProfile')
  if (mappers.length)
    hooks.mapExternalProfile = async (context) => {
      let result: Awaited<ReturnType<(typeof mappers)[number]>>
      for (const map of mappers) {
        const fields = await map({ ...context, providerUser: { ...context.providerUser, ...result } })
        if (fields) result = { ...result, ...fields }
      }
      return result
    }

  const contributors = collect('onCreateUser')
  if (contributors.length)
    hooks.onCreateUser = async (context) => {
      let result: CreateUserFields = {}
      for (const contribute of contributors)
        result = { ...result, ...await contribute(context) }
      return result
    }

  const afterLink = collect('onAfterLinkAccount')
  const signIn = collect('onSignIn')
  const signOut = collect('onSignOut')
  const errors = collect('onError')
  if (afterLink.length) hooks.onAfterLinkAccount = context => runObservers(afterLink, context)
  if (signIn.length) hooks.onSignIn = context => runObservers(signIn, context)
  if (signOut.length) hooks.onSignOut = context => runObservers(signOut, context)
  if (errors.length) hooks.onError = context => runObservers(errors, context)
  return hooks
}

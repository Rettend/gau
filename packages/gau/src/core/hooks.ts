import type { AuthUser, OAuthTokens } from '../oauth'
import type { Cookies } from './cookies'
import type { Auth } from './createAuth'
import type { ErrorContext } from './errors'
import type { Account, GauServerSession, NewUser, User } from './types'
import { ErrorCodes, GauError, isBrowserAuthRequest, logError } from './errors'

type Awaitable<T> = T | Promise<T>
type Decision = void | { allow: true } | { allow: false, response?: Response }
export type OAuthExchangeResult = void | { handled: true, response: Response } | { handled: false }

export interface MapExternalProfileContext {
  request: Request
  providerId: string
  providerUser: Readonly<AuthUser>
  tokens: OAuthTokens
  isLinking: boolean
}

export interface OAuthExchangeContext extends MapExternalProfileContext {
  state: string
  /** Empty for OpenID 2.0; use request.url to inspect the assertion. */
  code: string
  codeVerifier: string
  callbackUri?: string | null
  redirectTo: string
  /** Staged response cookies, sent only if the flow succeeds or the exchange is handled. */
  cookies: Cookies
  sessionUserId?: string
}

export type SignInMethod = { method: 'oauth', tokens: OAuthTokens } | { method: 'email', tokens?: undefined }

export interface BeforeSignInContext {
  request: Request
  providerId: string
  method: 'oauth' | 'email'
  action: 'create' | 'signIn' | 'autoLink' | 'link'
  user: Readonly<User> | null
  /** The address verified for this sign-in, independent of the stored user's email. */
  verifiedEmail: string | null
}

export type BeforeLinkAccountContext = SignInMethod & {
  request: Request
  providerId: string
  /** For a new user this ID is reserved but the user does not exist yet. */
  userId: string
  providerUser: Readonly<AuthUser>
  isLinking: boolean
}

export type AfterLinkAccountContext = BeforeLinkAccountContext & {
  /** The first account for a new user also counts as a link. */
  action: 'link' | 'update'
  /** Persisted account data, including the user ID. Keep provider tokens server-side. */
  account: Readonly<Account>
}

export interface CreateUserContext {
  request: Request
  providerId: string
  /** The new user's email: set only when the provider verified it, otherwise null. */
  email: string | null
  /** The provider profile. Its `email` may be unverified; check `emailVerified` before trusting it. */
  profile: Readonly<AuthUser>
}

export type CreateUserFields =
  Partial<Omit<NewUser, 'id' | 'email' | 'emailVerified' | 'sessionVersion'>> & Record<string, unknown>

export interface SignInContext {
  request: Request
  auth: Auth
  user: User
  providerId: string
  method: 'oauth' | 'email' | (string & {})
  isLinking: boolean
  isNewUser: boolean
  cookies: Cookies
}

export interface SignOutContext {
  /** The session being signed out, or null without one. An everywhere sign-out reads it before revoking. */
  getServerSession: () => Promise<GauServerSession | null>
  request: Request
  auth: Auth
  cookies: Cookies
}

export interface AuthHooks {
  /** Authorize a resolved identity before creating a user, linking, or updating an existing account. */
  onBeforeSignIn?: (context: BeforeSignInContext) => Awaitable<Decision>
  /** Intercept an OAuth exchange before user resolution. A handled response skips Gau's writes. */
  onOAuthExchange?: (context: OAuthExchangeContext) => Awaitable<OAuthExchangeResult>
  /** Map profile fields without changing the provider identity or elevating email verification. */
  mapExternalProfile?: (context: MapExternalProfileContext) => Awaitable<Partial<AuthUser> | null | undefined>
  /** Gate a new account link (including first sign-in) before any user or account is written. */
  onBeforeLinkAccount?: (context: BeforeLinkAccountContext) => Awaitable<Decision>
  /** Observe a successful account write. Errors reach onError but do not refuse sign-in. */
  onAfterLinkAccount?: (context: AfterLinkAccountContext) => Awaitable<void>
  /** Contribute columns before a new user is written. Throwing refuses sign-in. */
  onCreateUser?: (context: CreateUserContext) => Awaitable<CreateUserFields | void>
  /** Observe a completed sign-in or link before the response is sent. */
  onSignIn?: (context: SignInContext) => Awaitable<void>
  /** Observe sign-out after session cookies are staged for deletion. */
  onSignOut?: (context: SignOutContext) => Awaitable<void>
  /** Observe errors on the server. A returned response overrides Gau's handling only for browser navigations. */
  onError?: (context: ErrorContext) => Awaitable<Response | undefined>
}

/** Only the application's error hook gets the cause; clients get a stable error. */
export async function runSignInHook<C, R>(hook: ((context: C) => Awaitable<R>) | undefined, context: C): Promise<R | undefined> {
  try {
    return await hook?.(context)
  }
  catch (cause) {
    throw new GauError(ErrorCodes.AUTH_HOOK_FAILED, { cause })
  }
}

export function hookDenial(decision: Decision, request: Request, auth: Auth, code: 'LINKING_NOT_ALLOWED' | 'FORBIDDEN' = 'LINKING_NOT_ALLOWED'): Response | undefined {
  if (decision?.allow !== false)
    return
  if (decision.response && isBrowserAuthRequest(request, auth))
    return decision.response
  const status = decision.response && decision.response.status >= 400 ? decision.response.status : undefined
  throw new GauError(code, { status })
}

export async function observeAccountWrite(
  auth: Auth, context: BeforeLinkAccountContext, providerAccountId: string, action: AfterLinkAccountContext['action'],
): Promise<void> {
  const observe = auth.hooks.onAfterLinkAccount
  if (!observe) return

  try {
    const account = (await auth.adapter.getAccounts(context.userId))
      .find(account => account.provider === context.providerId && account.providerAccountId === providerAccountId)
    if (account)
      await observe({ ...context, action, account })
  }
  catch (cause) {
    await reportObserverFailure(auth, context.request, 'The account link observer failed.', cause)
  }
}

export async function reportObserverFailure(
  auth: Auth,
  request: Request,
  message: string,
  cause: unknown,
): Promise<void> {
  // The hook gets its own copy, so what it changes is never logged.
  const failure = () => new GauError(ErrorCodes.AUTH_HOOK_FAILED, message, { cause, status: 500 })
  try {
    if (auth.hooks.onError) {
      await auth.hooks.onError({ error: failure(), request })
      return
    }
  }
  catch {
    // Error reporting cannot change the outcome of a completed action.
  }
  logError(auth, failure())
}

export async function observeSignIn(context: SignInContext): Promise<void> {
  const { auth, request } = context
  try {
    await auth.hooks.onSignIn?.({ ...context, user: { ...context.user } })
  }
  catch (cause) {
    await reportObserverFailure(auth, request, 'The sign-in observer failed.', cause)
  }
}

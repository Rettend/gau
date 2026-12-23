import type { OAuthProvider } from '../../oauth'
import type { Auth } from '../createAuth'
import type { User } from '../types'
import type { OAuthTransaction } from './oauthTransaction'
import { authInternals } from '../authInternals'
import { cookiePolicy, Cookies, parseCookies, setSessionCookies } from '../cookies'
import { ErrorCodes, GauConfigError, GauError, handleError, isBrowserAuthRequest } from '../errors'
import { observeSignIn, runSignInHook } from '../hooks'
import { json, redirect } from '../response'
import { toClientUser } from '../clientSession'
import { isProviderSubject } from '../../oauth/utils'
import { assertCanChangeLogins } from '../plugins'
import { isEmailProvider } from '../providers'
import { appURL } from '../publicURL'
import { safeRedirect } from '../redirect'
import { htmlResponse, renderRedirectPage } from '../templates'
import { getSessionTokenFromRequest } from '../utils'
import { checkLinkUser } from './link'
import { consumeOAuthTransaction, invalidAttempt } from './oauthTransaction'
import { issueSessionExchange, usesSessionExchange } from './sessionExchange'
import { applySignIn, normalizeEmail } from './signIn'

const PROVIDER_FAILED = 'The provider could not complete the sign-in.'

async function resolveLinkingSession(
  auth: Auth,
  request: Request,
  transaction: OAuthTransaction,
): Promise<User | null> {
  const { linkUserId, linkSessionVersion } = transaction
  if (!linkUserId) return null
  if (linkSessionVersion !== undefined) return (await checkLinkUser(request, auth, linkUserId, linkSessionVersion)).user
  const { token } = getSessionTokenFromRequest(request, auth)
  const session = token ? await auth.validateSession(token) : null
  if (session?.user.id !== linkUserId)
    throw new GauError(ErrorCodes.UNAUTHORIZED, 'Sign in to the same account again before linking.')
  assertCanChangeLogins(auth.plugins, session)
  return session.user
}

/** Native PKCE clients wait on their redirect target; deliver failures as an OAuth-style error. */
function nativeErrorResponse(auth: Auth, redirectTo: string, url: URL, errorCode: string): Response {
  const destination = new URL(redirectTo, appURL(auth, url))
  destination.searchParams.delete('code')
  destination.searchParams.set('error', errorCode)
  return redirect(destination.href)
}

async function buildFinalResponse(
  auth: Auth,
  user: User,
  redirectTo: string,
  url: URL,
  cookies: Cookies,
  clientChallenge?: string,
  linkedProvider?: string,
): Promise<Response> {
  const publicURL = appURL(auth, url)
  const destination = new URL(redirectTo, publicURL)
  // A link keeps the current session; it never issues a new session or exchange grant.
  if (linkedProvider !== undefined && usesSessionExchange(auth, publicURL, destination, clientChallenge)) {
    destination.searchParams.delete('code')
    destination.searchParams.set('linked', linkedProvider)
    if (!clientChallenge) return redirect(destination.href)
    return htmlResponse(renderRedirectPage({ title: 'Account linked', redirectUrl: destination.href }, publicURL, auth))
  }
  if (linkedProvider === undefined && usesSessionExchange(auth, publicURL, destination, clientChallenge)) {
    if (!clientChallenge) throw new GauError(ErrorCodes.PKCE_CHALLENGE_MISSING)
    const authCode = await issueSessionExchange(auth, user, clientChallenge)
    destination.searchParams.set('code', authCode)
    return htmlResponse(renderRedirectPage({ redirectUrl: destination.href }, publicURL, auth))
  }

  const response = url.searchParams.get('redirect') === 'false'
    ? json({ user: toClientUser(user, auth) })
    : redirect(redirectTo)
  if (linkedProvider === undefined) {
    setSessionCookies(auth, cookies, await authInternals(auth).kit.mintSession(user))
  }
  return response
}

export async function handleCallback(request: Request, auth: Auth, providerId: string): Promise<Response> {
  const provider = auth.providerMap.get(providerId)
  if (!provider || isEmailProvider(provider))
    throw new GauError(ErrorCodes.PROVIDER_NOT_FOUND)

  const cookies = new Cookies(parseCookies(request.headers.get('Cookie')), cookiePolicy(auth))
  const url = new URL(request.url)
  const states = url.searchParams.getAll('state')
  const codes = url.searchParams.getAll('code')
  const code = provider.kind === 'openid2' ? '' : (codes[0] ?? '')
  const failure = provider.kind === 'openid2' ? undefined : providerFailure(providerId, url, code)
  const cancelled = failure?.code === ErrorCodes.OAUTH_CANCELLED
  let redirectTo = '/'
  // Set only for a verified transaction with a client challenge. Unverified
  // transactions keep the browser fallback; native clients get an error redirect.
  let nativeRedirect: string | undefined
  const cancelledResponse = (title?: string) => {
    if (!isBrowserAuthRequest(request, auth)) throw new GauError(ErrorCodes.OAUTH_CANCELLED)
    return htmlResponse(renderRedirectPage({ outcome: 'cancelled', title, redirectUrl: redirectTo }, url, auth))
  }
  if (cancelled && !states.length) return cancelledResponse()

  try {
    if (failure && !states.length) throw failure
    const transaction = await consumeOAuthTransaction(
      auth,
      cookies,
      provider,
      states.length === 1 ? states[0] : undefined,
    )
    if (codes.length > 1) throw invalidAttempt()
    redirectTo = safeRedirect(transaction.redirectTo, appURL(auth, url), auth)
    if (transaction.clientChallenge) nativeRedirect = redirectTo
    if (cancelled) {
      if (nativeRedirect !== undefined) throw new GauError(ErrorCodes.OAUTH_CANCELLED)
      return cookies.applyTo(cancelledResponse(transaction.linkUserId ? 'Linking cancelled' : undefined))
    }
    if (failure) throw failure
    return cookies.applyTo(await completeCallback(request, auth, provider, transaction, url, code, redirectTo, cookies))
  }
  catch (error) {
    const gauError = error instanceof GauError ? error : new GauError(ErrorCodes.INTERNAL_ERROR, { cause: error })
    const response = await handleError({
      error: new GauError(gauError.code, gauError.message, { status: gauError.status, redirectUrl: redirectTo, cause: gauError.cause }),
      request,
    }, auth)
    if (nativeRedirect !== undefined)
      return cookies.applyTo(nativeErrorResponse(auth, nativeRedirect, url, cancelled ? 'access_denied' : gauError.code))
    return cookies.applyTo(response)
  }
}

/** Why the provider sent no code. Its own error is only in the cause, which stays on the server. */
function providerFailure(providerId: string, url: URL, code: string): GauError | undefined {
  const error = url.searchParams.get('error')
  if (error === null && code) return
  if (error === 'access_denied') return new GauError(ErrorCodes.OAUTH_CANCELLED)
  // Anyone can open the callback URL, so quote what it says.
  const quote = (value: string) => JSON.stringify(value.slice(0, 1000))
  let cause = new Error(
    `${providerId} returned ${error === null ? 'no authorization code' : `the error ${quote(error)}`}`,
  )
  const description = url.searchParams.get('error_description')
  // A description can name the user. Production logs only the innermost error.
  if (description) cause = new Error(`${cause.message}: ${quote(description)}`, { cause })
  return new GauError(ErrorCodes.TOKEN_INVALID, PROVIDER_FAILED, { cause })
}

/** The OpenID return_to: the callback URI with `state` as its last parameter. */
function withState(callbackUri: string, state: string): string {
  const url = new URL(callbackUri)
  url.searchParams.set('state', state)
  return url.href
}

async function completeCallback(
  request: Request,
  auth: Auth,
  provider: OAuthProvider,
  transaction: OAuthTransaction,
  url: URL,
  code: string,
  redirectTo: string,
  cookies: Cookies,
): Promise<Response> {
  const providerId = provider.id
  const { state, callbackUri, nonce } = transaction
  const codeVerifier = transaction.codeVerifier ?? ''
  if (!codeVerifier && provider.kind !== 'openid2')
    throw new GauError(ErrorCodes.PKCE_MISSING)

  const sessionUser = await resolveLinkingSession(auth, request, transaction)
  if (!sessionUser && provider.linkOnly) throw new GauError(ErrorCodes.LINK_ONLY_PROVIDER)
  const publicURL = appURL(auth, url)
  if (
    !sessionUser &&
    !transaction.clientChallenge &&
    usesSessionExchange(auth, publicURL, new URL(redirectTo, publicURL))
  )
    throw new GauError(ErrorCodes.PKCE_CHALLENGE_MISSING)

  const context = { request, state, callbackUri }
  const oauthContext = { ...context, code, codeVerifier }
  const result = await (async () => {
    try {
      return provider.kind === 'openid2'
        ? {
            ...(await provider.validateCallback({ ...context, url, returnTo: withState(callbackUri, state) })),
            tokens: null,
          }
        : provider.kind === 'oidc'
          ? await provider.validateCallback({ ...oauthContext, nonce: nonce! })
          : await provider.validateCallback(oauthContext)
    }
    catch (cause) {
      if (cause instanceof GauConfigError)
        throw new GauError(ErrorCodes.INTERNAL_ERROR, { cause })
      // A custom provider may throw a GauError whose message includes its response.
      if (cause instanceof GauError)
        throw new GauError(cause.code, cause.code === ErrorCodes.TOKEN_INVALID ? PROVIDER_FAILED : undefined, { cause, status: cause.status })
      throw new GauError(ErrorCodes.TOKEN_INVALID, PROVIDER_FAILED, { cause })
    }
  })()
  const { user: rawUser, tokens: accountTokens } = result
  if (!isProviderSubject(rawUser?.id))
    throw new GauError(ErrorCodes.TOKEN_INVALID, PROVIDER_FAILED, { cause: new Error(`Provider "${providerId}" returned no usable account ID`) })
  // Identity-only flows give hooks an empty token object.
  const tokens = accountTokens ?? {}

  const common = { request, providerId, tokens, isLinking: !!sessionUser }
  // Hook cookies are staged separately so a later refusal cannot send them.
  let hookCookies: Cookies | undefined
  if (auth.hooks.onOAuthExchange) {
    hookCookies = new Cookies(parseCookies(request.headers.get('Cookie')), cookiePolicy(auth))
    const exchange = await runSignInHook(auth.hooks.onOAuthExchange, {
      ...common, providerUser: { ...rawUser }, state, code, codeVerifier, callbackUri, redirectTo, cookies: hookCookies,
      sessionUserId: sessionUser?.id,
    })
    if (exchange?.handled) {
      if (exchange.response.status >= 400 && !isBrowserAuthRequest(request, auth))
        throw new GauError(ErrorCodes.AUTH_HOOK_FAILED, { status: exchange.response.status })
      return hookCookies.applyTo(exchange.response)
    }
  }

  const mapped = await runSignInHook(auth.hooks.mapExternalProfile, { ...common, providerUser: { ...rawUser } })
  const providerUser = { ...rawUser, ...mapped, id: rawUser.id }
  const verifiedEmail = rawUser.emailVerified === true ? normalizeEmail(rawUser.email) : null
  const email = normalizeEmail(providerUser.email)
  providerUser.email = email
  providerUser.emailVerified = !!email && email === verifiedEmail && providerUser.emailVerified === true

  const signIn = await applySignIn(auth, {
    ...common, method: 'oauth', providerUser, sessionUser, accountTokens,
    accountType: provider.kind === 'openid2' ? 'openid' : undefined,
    allowEmailAutoLink: provider.allowEmailAutoLink,
  })
  if ('response' in signIn)
    return signIn.response

  if (auth.hooks.onSignIn) {
    hookCookies ??= new Cookies(parseCookies(request.headers.get('Cookie')), cookiePolicy(auth))
    await observeSignIn({
      request, auth, user: signIn.user, providerId, method: 'oauth', isLinking: common.isLinking,
      isNewUser: signIn.created, cookies: hookCookies,
    })
  }
  const response = await buildFinalResponse(
    auth,
    signIn.user,
    redirectTo,
    url,
    cookies,
    transaction.clientChallenge,
    sessionUser ? providerId : undefined,
  )
  return hookCookies?.applyTo(response) ?? response
}

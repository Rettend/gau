import type { Auth } from '../createAuth'
import { cookiePolicy, Cookies, CSRF_MAX_AGE, parseCookies } from '../cookies'
import { randomToken } from '../encoding'
import { ErrorCodes, GauError } from '../errors'
import { json, redirect } from '../response'
import { isTrustedOrigin } from '../origins'
import { isEmailProvider } from '../providers'
import { appURL, publicAuthURL } from '../publicURL'
import { resolveRedirect } from '../redirect'
import { getSessionTokenFromRequest } from '../utils'
import { clearOAuthTransactions, storeOAuthTransaction } from './oauthTransaction'
import { usesSessionExchange, validateClientChallenge } from './sessionExchange'

export function verifyRequestOrigin(request: Request, auth: Auth): boolean {
  const origin = request.headers.get('origin')
  return !!origin && isTrustedOrigin(origin, auth, new URL(request.url).origin)
}

export function readOAuthRedirect(url: URL, auth: Auth): string | null {
  const requested = url.searchParams.get('redirectTo')
  if (requested === null) return null
  const destination = resolveRedirect(requested, appURL(auth, url), auth)
  if (destination === null) throw new GauError(ErrorCodes.INVALID_REDIRECT_URL)
  return destination
}

export function rejectCrossSiteCookieStart(request: Request, auth: Auth, url: URL): void {
  const site = request.headers.get('Sec-Fetch-Site')
  const origin = request.headers.get('Origin')
  // Listing an origin lets it use the session cookie from another site.
  if (origin && auth.cors && auth.trustedOrigins.includes(origin)) return
  // Another subdomain is same-site too. Only apps with a front end on another web origin link from one.
  const ownOrigin = appURL(auth, url).origin
  const allowsSameSite = auth.trustedOrigins.some((trusted) => /^https?:/.test(trusted) && trusted !== ownOrigin)
  if (
    site === 'cross-site' ||
    (site === 'same-site' && !allowsSameSite) ||
    (origin && !isTrustedOrigin(origin, auth, url.origin))
  )
    throw new GauError(ErrorCodes.FORBIDDEN, 'Cross-site requests cannot start OAuth with a session cookie.')
}

export interface LinkStart {
  userId: string
  /** Set for a link started with a link code. */
  sessionVersion?: number
  /** When the app's session ends, in epoch seconds. */
  expiresAt?: number
}

/** Other tabs can finish their own sign-in, but abandoned attempts must not pile up in the Cookie header. */
const MAX_OTHER_ATTEMPTS = 2

export async function prepareOAuthRedirect(
  request: Request,
  auth: Auth,
  providerId: string,
  link?: LinkStart,
): Promise<Response> {
  const provider = auth.providerMap.get(providerId)
  if (!provider || isEmailProvider(provider))
    throw new GauError(ErrorCodes.PROVIDER_NOT_FOUND)

  const url = new URL(request.url)
  const returnJson = url.searchParams.get('redirect') === 'false'
  const requestCookies = parseCookies(request.headers.get('Cookie'))
  const cookies = new Cookies(requestCookies, cookiePolicy(auth))
  if (returnJson && getSessionTokenFromRequest(request, auth).source === 'cookie')
    rejectCrossSiteCookieStart(request, auth, url)

  const redirectTo = readOAuthRedirect(url, auth) ?? '/'
  const promptParam = url.searchParams.get('prompt')
  const clientChallenge = url.searchParams.get('code_challenge')

  if (clientChallenge !== null) validateClientChallenge(clientChallenge)
  const publicURL = appURL(auth, url)
  // Links keep the current session and never issue an exchange code.
  if (!link && clientChallenge === null && usesSessionExchange(auth, publicURL, new URL(redirectTo, publicURL)))
    throw new GauError(ErrorCodes.PKCE_CHALLENGE_MISSING)

  const callbackUri = provider.redirectUri ?? publicAuthURL(auth, `callback/${encodeURIComponent(providerId)}`, url).href
  const params = promptParam ? { prompt: promptParam } : undefined

  if (!link && provider.linkOnly)
    throw new GauError(ErrorCodes.LINK_ONLY_PROVIDER)

  let authUrl: URL | null
  const state = randomToken()
  let codeVerifier: string | undefined
  let nonce: string | undefined
  const context = { request, state, callbackUri }
  try {
    if (provider.kind === 'openid2') {
      authUrl = await provider.getAuthorizationUrl(context)
    }
    else {
      codeVerifier = randomToken()
      const oauthContext = { ...context, codeVerifier, params }
      if (provider.kind === 'oidc') {
        nonce = randomToken()
        authUrl = await provider.getAuthorizationUrl({ ...oauthContext, nonce })
      }
      else {
        authUrl = await provider.getAuthorizationUrl(oauthContext)
      }
    }
  }
  catch (error) {
    throw new GauError(ErrorCodes.AUTHORIZATION_URL_FAILED, { cause: error })
  }

  if (!authUrl)
    throw new GauError(ErrorCodes.AUTHORIZATION_URL_FAILED)

  clearOAuthTransactions(auth, cookies, requestCookies, MAX_OTHER_ATTEMPTS)
  await storeOAuthTransaction(
    auth,
    cookies,
    {
      providerId,
      state,
      codeVerifier,
      nonce,
      redirectTo,
      // The token exchange must repeat the redirect URI the provider actually sent.
      callbackUri: authUrl.searchParams.get('redirect_uri') ?? callbackUri,
      clientChallenge: clientChallenge ?? undefined,
      linkUserId: link?.userId,
      linkSessionVersion: link?.sessionVersion,
    },
    Math.min(CSRF_MAX_AGE, (link?.expiresAt ?? Infinity) - Math.floor(Date.now() / 1000)),
  )

  return cookies.applyTo(returnJson ? json({ url: authUrl.href }) : redirect(authUrl.href))
}

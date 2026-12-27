import type { Auth } from '../createAuth'
import { cookieName, cookiePolicy, Cookies, parseCookies, setSessionEpoch, V1_SESSION_COOKIE_NAME } from '../cookies'
import { json } from '../response'
import { ErrorCodes, GauError } from '../errors'
import { reportObserverFailure } from '../hooks'
import { assertCanChangeLogins } from '../plugins'
import { appURL } from '../publicURL'
import { resolveRedirect } from '../redirect'
import { createRequestSessionCache } from '../serverSession'
import { clearOAuthTransactions } from './oauthTransaction'
import { prepareOAuthRedirect } from './utils'

export async function handleSignIn(request: Request, auth: Auth, providerId: string): Promise<Response> {
  return prepareOAuthRedirect(request, auth, providerId)
}

export async function handleSignOut(request: Request, auth: Auth): Promise<Response> {
  const url = new URL(request.url)
  const redirectTo = url.searchParams.get('redirectTo')
  let destination: URL | undefined
  if (redirectTo !== null) {
    // Behind a prefix-stripping proxy the request URL is internal; validate and build against the public URL.
    const publicURL = appURL(auth, url)
    const resolved = resolveRedirect(redirectTo, publicURL)
    destination = resolved === null ? undefined : new URL(resolved, publicURL)
    if (destination?.origin !== publicURL.origin)
      throw new GauError(ErrorCodes.INVALID_REDIRECT_URL, 'Sign-out redirects must use the same origin.')
  }
  const { getServerSession } = createRequestSessionCache(auth, request)
  if (url.searchParams.get('everywhere') === 'true') {
    const session = await getServerSession()
    if (!session)
      throw new GauError(ErrorCodes.UNAUTHORIZED)
    // Ending every session of the user is credential management, like adding or removing a sign-in method.
    assertCanChangeLogins(auth.plugins, session)
    if (!(await auth.revokeSessions(session.user.id)))
      throw new GauError(ErrorCodes.UNAUTHORIZED)
  }
  const requestCookies = parseCookies(request.headers.get('Cookie'))
  const cookies = new Cookies(requestCookies, cookiePolicy(auth))
  const sessionName = cookieName(auth, 'session')
  cookies.delete(sessionName)
  const hasV1Cookie = auth.session.acceptV1 && requestCookies.has(V1_SESSION_COOKIE_NAME)
  if (hasV1Cookie && sessionName !== V1_SESSION_COOKIE_NAME) cookies.delete(V1_SESSION_COOKIE_NAME)
  if (hasV1Cookie || requestCookies.has(sessionName) || requestCookies.has(cookieName(auth, 'session-backup')))
    setSessionEpoch(auth, cookies)
  clearOAuthTransactions(auth, cookies, requestCookies)
  try {
    await auth.hooks.onSignOut?.({ request, auth, cookies, getServerSession })
  }
  catch (cause) {
    await reportObserverFailure(auth, request, 'The sign-out observer failed.', cause)
  }

  const response = destination
    ? new Response(null, { status: 303, headers: { Location: destination.href } })
    : json({ message: 'Signed out' })
  return cookies.applyTo(response)
}

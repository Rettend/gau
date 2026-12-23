import type { Auth } from '../createAuth'
import type { User } from '../types'
import type { OneTimeRecord } from './oneTimeRecord'
import { ErrorCodes, GauError } from '../errors'
import { json } from '../response'
import { assertCanChangeLogins } from '../plugins'
import { isEmailProvider } from '../providers'
import { appURL, publicAuthURL } from '../publicURL'
import { resolveRedirect } from '../redirect'
import {
  continueWithPage,
  htmlResponse,
  renderErrorPage,
  renderLinkConfirmation,
  renderRedirectPage,
} from '../templates'
import { getSessionTokenFromRequest } from '../utils'
import { readBodyText } from './body'
import { issueOneTimeRecord, readOneTimeRecord } from './oneTimeRecord'
import { prepareOAuthRedirect, readOAuthRedirect, rejectCrossSiteCookieStart } from './utils'

const LINK_CODE = 'oauth-link'
const LINK_CODE_TTL_MS = 5 * 60_000
const LINK_CODE_INVALID = 'This link has expired or was already used. Start linking again from the app.'
const SIGN_IN_FIRST = 'Sign in and try again.'

/** What an app with a bearer session asked for, kept until the browser opens the link. */
interface LinkHandoff {
  provider: string
  /** Query of the app's request. */
  search: string
  userId: string
  sessionVersion: number
  /** When the app's session ends, in epoch seconds. */
  sessionExpiresAt?: number
}

export async function handleLink(request: Request, auth: Auth, providerId: string): Promise<Response> {
  const url = new URL(request.url)
  const linkCode = url.searchParams.get('link_code')
  if (linkCode) {
    const record = await readHandoff(auth, providerId, linkCode)
    const { user, sameUser } = await checkLinkUser(request, auth, record.value.userId, record.value.sessionVersion)
    if (sameUser) return startHandoffLink(request, auth, record)

    // This browser isn't signed in to the app's account, so ask first.
    return htmlResponse(
      renderLinkConfirmation({
        provider: providerId,
        account: user,
        action: publicAuthURL(auth, `link/${encodeURIComponent(providerId)}`, url).pathname,
        linkCode,
      }),
    )
  }

  const { token, source } = getSessionTokenFromRequest(request, auth)
  if (!token) throw new GauError(ErrorCodes.UNAUTHORIZED, SIGN_IN_FIRST)
  if (source === 'cookie')
    rejectCrossSiteCookieStart(request, auth, url)

  const session = await auth.validateSession(token)
  if (!session) throw new GauError(ErrorCodes.UNAUTHORIZED, SIGN_IN_FIRST)
  assertCanChangeLogins(auth.plugins, session)

  // The attempt's cookie has to be set in the browser, which can't send the app's bearer token.
  if (url.searchParams.get('redirect') === 'false' && source === 'bearer') {
    const provider = auth.providerMap.get(providerId)
    if (!provider || isEmailProvider(provider))
      throw new GauError(ErrorCodes.PROVIDER_NOT_FOUND)
    readOAuthRedirect(url, auth)
    url.searchParams.delete('redirect')
    const {
      user: { id: userId, sessionVersion },
      session: { exp: sessionExpiresAt },
    } = session
    const handoff: LinkHandoff = { provider: providerId, search: url.search, userId, sessionVersion, sessionExpiresAt }
    const code = await issueOneTimeRecord(
      auth,
      LINK_CODE,
      handoff,
      Math.min(Date.now() + LINK_CODE_TTL_MS, (sessionExpiresAt ?? Infinity) * 1000),
    )
    const handoffURL = auth.baseURL
      ? publicAuthURL(auth, `link/${encodeURIComponent(providerId)}`, url)
      : new URL(url.pathname, url)
    handoffURL.searchParams.set('link_code', code)
    return json({ url: handoffURL.href })
  }

  return prepareOAuthRedirect(request, auth, providerId, { userId: session.user.id })
}

/** Finishes the confirmation page: `Link account` goes to the provider, `Cancel` back to the app. */
export async function handleLinkConfirmation(request: Request, auth: Auth, providerId: string): Promise<Response> {
  // Only this page's own form may confirm, even where `trustedOrigins` or development mode accepts other origins.
  if (request.headers.get('Origin') !== publicAuthURL(auth, 'link', request.url).origin)
    throw new GauError(ErrorCodes.FORBIDDEN, 'Forbidden')
  const site = request.headers.get('Sec-Fetch-Site')
  if (site && site !== 'same-origin')
    throw new GauError(ErrorCodes.FORBIDDEN, 'Forbidden')
  if (request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded')
    throw new GauError(ErrorCodes.INVALID_REQUEST)

  const form = new URLSearchParams(await readBodyText(request))
  const linkCode = form.get('link_code')
  const action = form.get('action')
  if (!linkCode || (action !== 'continue' && action !== 'cancel')) throw new GauError(ErrorCodes.INVALID_REQUEST)

  const record = await readHandoff(auth, providerId, linkCode)
  if (action === 'cancel') {
    await consumeHandoff(record)
    return cancelLink(auth, record.value, request)
  }

  await checkLinkUser(request, auth, record.value.userId, record.value.sessionVersion)
  const started = await startHandoffLink(request, auth, record)
  return continueWithPage(started, {
    title: `Continue to ${providerId}`,
    message: 'Redirecting you to sign in...',
  })
}

async function readHandoff(auth: Auth, providerId: string, linkCode: string): Promise<OneTimeRecord<LinkHandoff>> {
  const record = await readOneTimeRecord<LinkHandoff>(auth, LINK_CODE, linkCode)
  if (record?.value.provider !== providerId) throw new GauError(ErrorCodes.UNAUTHORIZED, LINK_CODE_INVALID)
  return record
}

async function consumeHandoff(record: OneTimeRecord<LinkHandoff>): Promise<void> {
  if (!(await record.consume())) throw new GauError(ErrorCodes.UNAUTHORIZED, LINK_CODE_INVALID)
}

/** Check that an app-started link's user still has the same sessions, and isn't someone else in this browser. */
export async function checkLinkUser(
  request: Request,
  auth: Auth,
  userId: string,
  sessionVersion: number,
): Promise<{ user: User; sameUser: boolean }> {
  const user = await auth.adapter.getUser(userId)
  if (!user || user.sessionVersion !== sessionVersion)
    throw new GauError(ErrorCodes.UNAUTHORIZED, 'Sign in to the same account again before linking.')
  return { user, sameUser: await checkBrowserAccount(request, auth, userId) }
}

async function checkBrowserAccount(request: Request, auth: Auth, userId: string): Promise<boolean> {
  const { token, source } = getSessionTokenFromRequest(request, auth)
  if (source !== 'cookie' || !token) return false
  const browserSession = await auth.validateSession(token)
  if (!browserSession?.user) return false
  if (browserSession.user.id !== userId)
    throw new GauError(ErrorCodes.FORBIDDEN, 'This browser is signed in to a different account. Sign out here or link from the app again.')
  assertCanChangeLogins(auth.plugins, browserSession)
  return true
}

async function startHandoffLink(request: Request, auth: Auth, record: OneTimeRecord<LinkHandoff>): Promise<Response> {
  await consumeHandoff(record)
  const { provider, search, userId, sessionVersion, sessionExpiresAt } = record.value
  const url = new URL(request.url)
  url.search = search
  // The app chose the link's options; the browser only supplies its cookies.
  const start = new Request(url, { headers: request.headers })
  return prepareOAuthRedirect(start, auth, provider, { userId, sessionVersion, expiresAt: sessionExpiresAt })
}

function cancelLink(auth: Auth, { search }: LinkHandoff, request: Request): Response {
  const publicURL = appURL(auth, request.url)
  const requested = new URLSearchParams(search).get('redirectTo')
  const resolved = requested === null ? null : resolveRedirect(requested, publicURL, auth)
  if (resolved === null)
    return htmlResponse(renderErrorPage({ title: 'Linking cancelled', message: 'No account was linked.' }))
  // The app's own redirect already carries its `state`, so it can match the cancellation to the link.
  const destination = new URL(resolved, publicURL)
  destination.searchParams.delete('code')
  destination.searchParams.set('error', 'access_denied')
  return htmlResponse(
    renderRedirectPage(
      {
        outcome: 'cancelled',
        title: 'Linking cancelled',
        message: 'No account was linked. Returning you to the app...',
        redirectUrl: destination.href,
      },
      publicURL,
      auth,
    ),
  )
}

export async function handleUnlink(request: Request, auth: Auth, providerId: string): Promise<Response> {
  const sessionToken = getSessionTokenFromRequest(request, auth).token

  if (!sessionToken)
    throw new GauError(ErrorCodes.UNAUTHORIZED)

  const session = await auth.validateSession(sessionToken)
  if (!session || !session.user)
    throw new GauError(ErrorCodes.UNAUTHORIZED)
  assertCanChangeLogins(auth.plugins, session)

  await auth.unlinkAccount(session.user.id, providerId)

  return json({ message: 'Account unlinked successfully' })
}

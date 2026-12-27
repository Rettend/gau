import type { Auth, RefreshSessionResult } from '../createAuth'
import type { Session } from '../types'
import { decodeJwt } from 'jose'
import { cookieName } from '../cookies'
import { ErrorCodes, GauError, handleError } from '../errors'
import { json, REFRESHED_TOKEN_HEADER } from '../response'
import { toClientSession } from '../clientSession'
import { getSessionTokenFromRequest } from '../utils'
import { exposeRefreshedToken } from './cors'

export async function handleSession(request: Request, auth: Auth): Promise<Response> {
  const { token: sessionToken } = getSessionTokenFromRequest(request, auth)

  if (!sessionToken)
    return json(toClientSession(null, auth))

  const sessionData = await auth.validateSession(sessionToken)
  // Leave the cookie alone: another tab may have signed in while this request was on its way.
  if (!sessionData) {
    const error = new GauError(ErrorCodes.SESSION_INVALID)
    const { status } = await handleError({ error, request }, auth)
    return json({ ...error.toJSON(), ...toClientSession(null, auth) }, { status })
  }

  const refreshed = await refreshRequestSession(auth, request)
  if (!refreshed) return json(toClientSession(sessionData, auth))
  const session = decodeJwt<Session>(refreshed.token)
  return writeRefreshedSession(auth, refreshed, json(toClientSession({ ...sessionData, session }, auth)))
}

/** Refreshes the request's session as configured by `session.refresh` in createAuth. */
export async function refreshRequestSession(auth: Auth, request: Request): Promise<RefreshSessionResult | null> {
  if (auth.session.refresh === false)
    return null
  return auth.refreshSession(request, auth.session.refresh)
}

export interface PendingResponse {
  /** A framework-managed response head, if different from the returned Response. */
  responseStub?: { headers: Headers; committed?: boolean }
  /** Outgoing cookies not yet included in response headers. */
  setCookies?: Iterable<string>
}

function setsSessionCookie(cookies: Iterable<string>, sessionName: string): boolean {
  for (const cookie of cookies) {
    const equals = cookie.indexOf('=')
    if (equals !== -1 && cookie.slice(0, equals).trim() === sessionName) return true
  }
  return false
}

function changesSession(headers: Headers, sessionName: string): boolean {
  return headers.has(REFRESHED_TOKEN_HEADER) || setsSessionCookie(headers.getSetCookie(), sessionName)
}

function preventSharedCaching(headers: Headers): void {
  headers.set('Cache-Control', 'private, no-store')
  headers.delete('CDN-Cache-Control')
  headers.delete('Surrogate-Control')
}

/** Sends a refreshed session as a cookie or in `X-Refreshed-Token`, unless the response already changes the session. */
export function writeRefreshedSession(
  auth: Auth,
  refreshed: RefreshSessionResult,
  response: Response,
  { responseStub, setCookies }: PendingResponse = {},
): Response {
  const sessionName = cookieName(auth, 'session')
  // The route may have signed out or switched users while we were refreshing the incoming session.
  if (changesSession(response.headers, sessionName)
    || (responseStub && changesSession(responseStub.headers, sessionName))
    || (setCookies && setsSessionCookie(setCookies, sessionName)))
    return response

  const writeRefresh = (headers: Headers) => {
    preventSharedCaching(headers)
    if (refreshed.source === 'cookie')
      return refreshed.cookies.forEach((cookie) => headers.append('Set-Cookie', cookie))
    headers.set(REFRESHED_TOKEN_HEADER, refreshed.token)
    exposeRefreshedToken(headers)
  }
  let writeHeaders = writeRefresh
  if (responseStub && !responseStub.committed && responseStub.headers !== response.headers) {
    try {
      writeRefresh(responseStub.headers)
      // The framework can merge the stub with headers from the returned Response.
      writeHeaders = (headers) => {
        preventSharedCaching(headers)
        // The returned Response's list wins over the stub's in that merge.
        if (refreshed.source === 'bearer' && headers.has('Access-Control-Expose-Headers')) exposeRefreshedToken(headers)
      }
    }
    catch {
      // Fall back to writing directly to the returned Response.
    }
  }
  // A route may reuse the same Response across requests. Never attach credentials to it.
  const headers = new Headers(response.headers)
  writeHeaders(headers)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

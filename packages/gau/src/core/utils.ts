import { decodeJwt, decodeProtectedHeader } from 'jose'
import { cookieName, parseCookies, SESSION_COOKIE_NAME, V1_SESSION_COOKIE_NAME } from './cookies'

export type SessionTokenSource = 'cookie' | 'bearer'

/** Tokens from gau 1.x have no key ID. */
export function isV1Token(token: string): boolean {
  try {
    return decodeProtectedHeader(token).kid === undefined
  } catch {
    return false
  }
}

/**
 * Extract the session token from a Request.
 * Prefers Cookie, then falls back to Authorization: Bearer. Pass the auth
 * configuration to use a cookie name other than the production default.
 */
export function getSessionTokenFromRequest(
  request: Request,
  auth?: Parameters<typeof cookieName>[0] & { session?: { acceptV1?: boolean } },
): { token?: string, source?: SessionTokenSource } {
  const cookies = parseCookies(request.headers.get('Cookie'))
  const epoch = cookies.get(auth ? cookieName(auth, 'session-epoch') : '__Host-gau-session-epoch')
  const acceptV1 = auth?.session?.acceptV1
  const cookieToken = cookies.get(auth ? cookieName(auth, 'session') : SESSION_COOKIE_NAME)
    ?? (acceptV1 && epoch === undefined ? cookies.get(V1_SESSION_COOKIE_NAME) : undefined)
  // Signing in or out sets the epoch cookie, which ends the use of a 1.x cookie.
  if (cookieToken && !(acceptV1 && epoch !== undefined && isV1Token(cookieToken))) {
    // Ignore a refresh that started before the browser signed out or changed sessions.
    if (epoch !== undefined) {
      try {
        const { refreshEpoch } = decodeJwt(cookieToken)
        if (refreshEpoch !== undefined && refreshEpoch !== epoch) {
          const backup = cookies.get(auth ? cookieName(auth, 'session-backup') : '__Host-gau-session-backup')
          return backup?.startsWith(`${epoch}.`) ? { token: backup.slice(epoch.length + 1), source: 'cookie' } : {}
        }
      } catch {
        // Malformed cookies still go through normal validation and clearing.
      }
    }
    return { token: cookieToken, source: 'cookie' }
  }

  const authHeader = request.headers.get('Authorization')
  if (authHeader?.startsWith('Bearer '))
    return { token: authHeader.substring(7), source: 'bearer' }

  return {}
}

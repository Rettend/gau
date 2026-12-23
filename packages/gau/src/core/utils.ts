import { decodeJwt } from 'jose'
import { cookieName, parseCookies, SESSION_COOKIE_NAME } from './cookies'

export type SessionTokenSource = 'cookie' | 'bearer'

/**
 * Extract the session token from a Request.
 * Prefers Cookie, then falls back to Authorization: Bearer. Pass the auth
 * configuration to use a cookie name other than the production default.
 */
export function getSessionTokenFromRequest(request: Request, auth?: Parameters<typeof cookieName>[0]): { token?: string, source?: SessionTokenSource } {
  const cookies = parseCookies(request.headers.get('Cookie'))
  const cookieToken = cookies.get(auth ? cookieName(auth, 'session') : SESSION_COOKIE_NAME)
  if (cookieToken) {
    // Ignore a refresh that started before the browser signed out or changed sessions.
    const epoch = cookies.get(auth ? cookieName(auth, 'session-epoch') : '__Host-gau-session-epoch')
    if (epoch !== undefined) {
      try {
        const { refreshEpoch } = decodeJwt(cookieToken)
        if (refreshEpoch !== undefined && refreshEpoch !== epoch) return {}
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

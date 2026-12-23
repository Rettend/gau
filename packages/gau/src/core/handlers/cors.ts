import type { Auth } from '../createAuth'
import { REFRESHED_TOKEN_HEADER } from '../response'
import { isTrustedOrigin } from '../origins'

export function isOriginAllowed(origin: string, auth: Auth, requestOrigin?: string): boolean {
  return auth.cors && isTrustedOrigin(origin, auth, requestOrigin)
}

export function exposeRefreshedToken(headers: Headers): void {
  const exposed = headers.get('Access-Control-Expose-Headers')?.split(',')
  if (!exposed?.some((name) => name.trim().toLowerCase() === REFRESHED_TOKEN_HEADER.toLowerCase()))
    headers.append('Access-Control-Expose-Headers', REFRESHED_TOKEN_HEADER)
}

export function setCorsHeaders(headers: Headers, request: Request, auth: Auth): void {
  if (!auth.cors) return
  const vary = headers.get('Vary')
  if (!vary?.split(',').some((name) => ['*', 'origin'].includes(name.trim().toLowerCase())))
    headers.append('Vary', 'Origin')

  const origin = request.headers.get('Origin')
  if (origin && isOriginAllowed(origin, auth, new URL(request.url).origin)) {
    headers.set('Access-Control-Allow-Origin', origin)
    headers.set('Access-Control-Allow-Credentials', 'true')
    exposeRefreshedToken(headers)
    if (request.method === 'OPTIONS') {
      headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      const requested = request.headers.get('Access-Control-Request-Headers')
      if (requested) headers.set('Access-Control-Allow-Headers', requested)
    }
  }
}

export function handlePreflight(request: Request, auth: Auth): Response {
  const headers = new Headers()
  setCorsHeaders(headers, request, auth)
  return new Response(null, { status: 204, headers })
}

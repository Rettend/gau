import type { Auth } from './createAuth'
import type { PluginRoute } from './plugins'
import { authInternals } from './authInternals'
import { cookiePolicy, Cookies, parseCookies } from './cookies'
import { ErrorCodes, GauError, handleError } from './errors'
import { handleEmail } from './handlers/email'
import { json } from './response'
import {
  handleCallback,
  handleLink,
  handleLinkConfirmation,
  handlePreflight,
  handleSession,
  handleSignIn,
  handleSignOut,
  handleToken,
  handleUnlink,
  setCorsHeaders,
  verifyRequestOrigin,
} from './handlers'
import { isPageForm, matchAuthPath } from './publicURL'
import { createRequestSessionCache } from './serverSession'
import { continueWithPage } from './templates'

/** `provider` is the last segment of the path. */
type Route = (request: Request, auth: Auth, provider: string) => Promise<Response>

const coreRoutes: Record<string, Route> = {
  'GET /session': handleSession,
  'GET /jwks': handleJWKS,
  'GET /:provider': handleSignIn,
  'GET /link/:provider': handleLink,
  'GET /callback/email': (request, auth) => handleEmail(request, auth, 'signin', true),
  'GET /callback/:provider': handleCallback,
  'POST /email': (request, auth) => handleEmail(request, auth),
  'POST /link/email': (request, auth) => handleEmail(request, auth, 'link'),
  'POST /link/:provider': handleLinkConfirmation,
  'POST /callback/email': (request, auth) => handleEmail(request, auth, 'signin', true),
  'POST /signout': handleSignOut,
  'POST /token': handleToken,
  'POST /unlink/:provider': handleUnlink,
}

/** First path segments that providers and plugins cannot use as an ID. */
export const RESERVED_AUTH_SEGMENTS: readonly string[] = [
  ...new Set(Object.keys(coreRoutes).map((route) => route.split('/')[1]!)),
].filter((segment) => segment !== ':provider')

async function handleJWKS(_request: Request, auth: Auth): Promise<Response> {
  if (!auth.getJWKS) throw new GauError(ErrorCodes.NOT_FOUND)
  return json(await auth.getJWKS())
}

function pluginRoute(handler: PluginRoute['handler']): Route {
  return async (request, auth) => {
    const cookies = new Cookies(parseCookies(request.headers.get('Cookie')), cookiePolicy(auth))
    return cookies.applyTo(
      await handler({
        request,
        url: new URL(request.url),
        auth,
        cookies,
        kit: authInternals(auth).kit,
        getServerSession: createRequestSessionCache(auth, request).getServerSession,
      }),
    )
  }
}

export function createHandler(auth: Auth): (request: Request) => Promise<Response> {
  const routes = new Map(Object.entries(coreRoutes))
  for (const { id, routes: added = [] } of auth.plugins) {
    for (const { method, path, handler } of added) routes.set(`${method} /${id}${path}`, pluginRoute(handler))
  }

  async function dispatch(request: Request, path: string): Promise<Response> {
    // POST /token reads and sets no cookies and requires the PKCE verifier, so native and CLI clients that
    // send no Origin header can redeem their exchange code.
    if (request.method === 'POST' && path !== '/token' && !verifyRequestOrigin(request, auth)) {
      const message = auth.development
        ? "Untrusted origin. Add its full origin, such as https://app.example.com, to 'trustedOrigins' in createAuth() or use 'localhost', '127.0.0.1', or '[::1]' for development."
        : 'Forbidden'
      throw new GauError(ErrorCodes.FORBIDDEN, message, { status: 403 })
    }

    if (request.method !== 'GET' && request.method !== 'POST') throw new GauError(ErrorCodes.METHOD_NOT_ALLOWED)
    const route =
      routes.get(`${request.method} ${path}`) ?? routes.get(`${request.method} ${path.replace(/[^/]+$/, ':provider')}`)
    if (!route) throw new GauError(ErrorCodes.NOT_FOUND)
    return route(request, auth, path.slice(path.lastIndexOf('/') + 1))
  }

  return async function (request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') return handlePreflight(request, auth)

    // Accepts both public and proxy-stripped mounts. Routes are relative to the matched mount.
    const { pathname } = new URL(request.url)
    const basePath = matchAuthPath(auth, pathname)
    const path = basePath === undefined ? undefined : pathname.slice(basePath.length).replace(/\/$/, '')

    let response: Response
    try {
      if (path === undefined) throw new GauError(ErrorCodes.NOT_FOUND)
      response = await dispatch(request, path)
    } catch (cause) {
      const error = cause instanceof GauError ? cause : new GauError(ErrorCodes.INTERNAL_ERROR, { cause })
      response = await handleError({ error, request }, auth)
    }

    // Also covers redirects from errorRedirect and from the app's hooks.
    if (path !== undefined && isPageForm(request.method, path))
      response = continueWithPage(response, { title: 'One moment', message: 'Taking you back to the app...' })
    // Responses from hooks can have immutable headers, so copy them.
    const headers = new Headers(response.headers)
    headers.set('Cache-Control', 'no-store')
    setCorsHeaders(headers, request, auth)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }
}

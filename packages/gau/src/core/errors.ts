import type { Auth } from './createAuth'
import type { RedirectPolicy } from './redirect'
import type { ErrorCode } from '../shared/errorCodes'
import { ErrorCodes, ErrorMessages } from '../shared/errorCodes'
import { isPageForm, matchAuthPath } from './publicURL'
import { resolveRedirect, safeRedirect } from './redirect'
import { htmlResponse, renderErrorPage } from './templates'

export { type ErrorCode, ErrorCodes, ErrorMessages }

/**
 * Default HTTP status codes for each error code.
 * Errors not listed here default to 400.
 */
export const ErrorStatuses: Partial<Record<ErrorCode, number>> = {
  EMAIL_RATE_LIMITED: 429,
  EMAIL_SEND_FAILED: 502,
  CSRF_INVALID: 403,
  UNAUTHORIZED: 401,
  SESSION_INVALID: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  PAYLOAD_TOO_LARGE: 413,
  INTERNAL_ERROR: 500,
  USER_CREATE_FAILED: 500,
  ACCOUNT_LINK_FAILED: 500,
  AUTHORIZATION_URL_FAILED: 500,
  SESSION_VALIDATION_FAILED: 500,
  ACCOUNT_ALREADY_LINKED: 409,
  EMAIL_ALREADY_EXISTS: 409,
  LINKING_NOT_ALLOWED: 403,
  AUTH_HOOK_FAILED: 403,
  IMPERSONATION_NOT_ALLOWED: 403,
  IMPERSONATION_TARGET_PROTECTED: 403,
}

export interface GauErrorOptions {
  /** HTTP status code (uses default for error code if not specified) */
  status?: number
  /** URL to redirect to after showing error (for OAuth flow errors) */
  redirectUrl?: string
  /** Server-only diagnostic. Never included in an error response. */
  cause?: unknown
}

/** A request error. Only pass a custom message that is safe to send to users. */
export class GauError extends Error {
  /** One of gau's codes, or your own, for example from a plugin route. */
  readonly code: ErrorCode | (string & {})
  readonly status: number
  readonly redirectUrl?: string
  override readonly cause?: unknown

  constructor(
    code: ErrorCode | (string & {}),
    messageOrOptions?: string | GauErrorOptions,
    options?: GauErrorOptions,
  ) {
    const message = typeof messageOrOptions === 'string'
      ? messageOrOptions
      : ErrorMessages[code as ErrorCode]
    const opts = typeof messageOrOptions === 'object'
      ? messageOrOptions
      : options ?? {}

    super(message)
    this.name = 'GauError'
    this.code = code
    const status = opts.status
    this.status = status !== undefined && Number.isInteger(status) && status >= 400 && status <= 599
      ? status
      : ErrorStatuses[code as ErrorCode] ?? 400
    this.redirectUrl = opts.redirectUrl
    this.cause = opts.cause
  }

  toJSON() {
    return { error: { code: this.code, message: this.message } }
  }
}

/** A configuration failure; its diagnostic message is intended for server operators only. */
export class GauConfigError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause })
    this.name = 'GauConfigError'
  }
}

export function createErrorRedirectUrl(baseUrl: string, error: GauError, requestUrl?: string | URL, policy?: RedirectPolicy): string {
  const destination = resolveRedirect(baseUrl, requestUrl, policy)
  if (destination === null)
    return '/'
  const url = new URL(destination, 'https://redirect.invalid')
  url.searchParams.set('code', error.code)
  url.searchParams.set('message', error.message)
  url.searchParams.set('status', String(error.status))
  if (error.redirectUrl !== undefined)
    url.searchParams.set('redirect', safeRedirect(error.redirectUrl, requestUrl, policy))
  else
    url.searchParams.delete('redirect')

  return destination.startsWith('/') ? url.pathname + url.search + url.hash : url.href
}

export interface ErrorContext {
  error: GauError
  request: Request
}

export function isUserFacingRequest(request: Request, basePath: string): boolean {
  const { pathname, searchParams } = new URL(request.url)
  const { method, headers } = request
  const path = pathname.slice(basePath.length)
  if (path === '/session' || path === '/jwks' || !(method === 'GET' || isPageForm(method, path))) return false
  if (
    /^Bearer(?:\s|$)/i.test(headers.get('Authorization') ?? '') ||
    /^application\/(?:[\w.+-]+\+)?json\b/i.test(headers.get('Content-Type') ?? '') ||
    searchParams.get('redirect') === 'false'
  )
    return false
  return headers.get('Sec-Fetch-Mode') === 'navigate' || /\btext\/html\b/i.test(headers.get('Accept') ?? 'text/html')
}

export function isBrowserAuthRequest(request: Request, auth: Auth): boolean {
  const basePath = matchAuthPath(auth, new URL(request.url).pathname)
  return basePath !== undefined && isUserFacingRequest(request, basePath)
}

/** Logs a failure when the app has no `onError` hook. */
export function logError(auth: Pick<Auth, 'development'>, { code, message, status, cause }: GauError): void {
  if (status < 500 && cause === undefined) return
  const summary = `Gau error ${code}: ${message}`
  if (cause === undefined) return console.error(summary)
  if (auth.development) return console.error(summary, cause)
  // Outer messages can hold query parameters, such as Drizzle's, so production logs only where the failure began.
  let origin = cause
  for (let depth = 0; depth < 20 && origin instanceof Error && origin.cause !== undefined; depth++)
    origin = origin.cause
  console.error(
    summary,
    origin instanceof Error ? `${origin.name}: ${origin.message}` : `Threw a value of type ${typeof origin}`,
  )
}

export async function handleError(context: ErrorContext, auth: Auth): Promise<Response> {
  const { request } = context
  let { error } = context
  const userFacing = error.code !== ErrorCodes.PAYLOAD_TOO_LARGE && isBrowserAuthRequest(request, auth)
  if (error.redirectUrl !== undefined) {
    const redirectUrl = safeRedirect(error.redirectUrl, request.url, auth)
    if (redirectUrl !== error.redirectUrl)
      error = new GauError(error.code, error.message, { status: error.status, cause: error.cause, redirectUrl })
  }

  // 1. Try custom onError handler
  if (auth.hooks.onError) {
    try {
      const response = await auth.hooks.onError({ error, request })
      if (response && userFacing)
        return response
    }
    catch {
      console.error('Gau onError hook failed while handling', error.code)
    }
  } else {
    logError(auth, error)
  }

  // 2. Try errorRedirect for user-facing requests
  if (auth.errorRedirect !== undefined && userFacing) {
    const redirectUrl = createErrorRedirectUrl(auth.errorRedirect, error, request.url, auth)
    return new Response(null, {
      status: 302,
      headers: { Location: redirectUrl },
    })
  }

  // 3. Default handling
  if (userFacing) {
    const html = renderErrorPage(
      {
        message: error.message,
        code: error.code,
        redirectUrl: error.redirectUrl,
      },
      request.url,
      auth,
    )
    return htmlResponse(html, error.status)
  }

  return Response.json(error.toJSON(), { status: error.status })
}

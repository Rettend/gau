import type { SerializeOptions } from 'cookie'
import { parseCookie, stringifySetCookie } from 'cookie'

interface CookieConfig {
  cookieOptions: SerializeOptions
  development: boolean
}

export function cookiePolicy(
  auth: CookieConfig,
  /** `flow` cookies have to arrive on a navigation from a provider or a mail client. */
  kind: 'session' | 'private' | 'flow' = 'session',
): SerializeOptions {
  const { cookieOptions, development } = auth
  // The cookie serializer also accepts case-insensitive values from JavaScript.
  const crossSite = typeof cookieOptions.sameSite === 'string' && cookieOptions.sameSite.toLowerCase() === 'none'
  return {
    encode: encodeURIComponent,
    ...cookieOptions,
    httpOnly: kind !== 'session' || (cookieOptions.httpOnly ?? true),
    path: cookieOptions.path ?? '/',
    sameSite: crossSite ? 'none' : kind === 'flow' ? 'lax' : (cookieOptions.sameSite ?? 'lax'),
    // Browsers require Secure for SameSite=None, including in development.
    secure: crossSite || (cookieOptions.secure ?? !development),
  }
}

export const DEFAULT_COOKIE_SERIALIZE_OPTIONS = cookiePolicy({ cookieOptions: {}, development: false })

export type Cookie = [string, string, SerializeOptions]

export function parseCookies(cookieHeader: string | null | undefined): Map<string, string> {
  const cookies = new Map<string, string>()
  if (cookieHeader) {
    const parsed = parseCookie(cookieHeader)
    for (const name in parsed)
      cookies.set(name, parsed[name]!)
  }
  return cookies
}

export class Cookies {
  #new: string[] = []

  constructor(
    private readonly requestCookies: Map<string, string>,
    private readonly defaultOptions: SerializeOptions,
  ) {}

  get(name: string): string | undefined {
    return this.requestCookies.get(name)
  }

  set(name: string, value: string, options?: SerializeOptions): void {
    const combinedOptions = { ...this.defaultOptions, ...options }
    // Reject malformed cookies while the caller can still handle the error.
    this.#new.push(stringifySetCookie({ ...combinedOptions, name, value }, { encode: combinedOptions.encode ?? encodeURIComponent }))
  }

  delete(name: string, options?: Omit<SerializeOptions, 'expires' | 'maxAge'>): void {
    this.set(name, '', { ...options, expires: new Date(0), maxAge: 0 })
  }

  toArray(): string[] {
    return [...this.#new]
  }

  toHeaders(): Headers {
    const headers = new Headers()
    for (const cookie of this.#new)
      headers.append('Set-Cookie', cookie)

    return headers
  }

  applyTo(response: Response): Response {
    const headers = new Headers(response.headers)
    for (const cookie of this.toHeaders().getSetCookie())
      headers.append('Set-Cookie', cookie)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }
}

/** Cookie names for the default production configuration. */
export const SESSION_COOKIE_NAME = '__Host-gau-session'
export const SESSION_STASH_COOKIE_NAME = '__Host-gau-session-stash'
/** The session cookie of gau 1.x, whatever the configuration. */
export const V1_SESSION_COOKIE_NAME = '__gau-session-token'

/** Resolve the cookie name for the effective auth configuration. */
export function cookieName(
  auth: CookieConfig,
  kind: 'session' | 'session-stash' | 'session-epoch' | 'session-backup' | `oauth-transaction-${string}` | `email-${string}`,
): string {
  const { secure, domain, path } = cookiePolicy(auth)
  if (!auth.development && secure && !domain && path === '/')
    return `__Host-gau-${kind}`

  const prefix = secure && domain ? '__Secure-gau-' : '__gau-'
  return `${prefix}${kind === 'session' ? 'session-token' : kind}`
}

export const CSRF_MAX_AGE = 60 * 10 // 10 minutes

/** Longer than a request from before the change of session can take. */
const SESSION_BACKUP_MAX_AGE = 60 * 10

/** Marks a change of session, so a refresh of the previous session that arrives late is ignored. */
export function setSessionEpoch(
  auth: CookieConfig,
  cookies: Cookies,
  session?: { token: string; maxAge: number },
): void {
  const options = cookiePolicy(auth, 'private')
  const epoch = crypto.randomUUID()
  cookies.set(cookieName(auth, 'session-epoch'), epoch, { ...options, maxAge: 400 * 86400 })
  // The late refresh still overwrites the session cookie, so keep a copy to restore the new session from.
  const backup = cookieName(auth, 'session-backup')
  if (session) {
    const maxAge = Math.min(session.maxAge, SESSION_BACKUP_MAX_AGE)
    cookies.set(backup, `${epoch}.${session.token}`, { ...options, maxAge })
  } else cookies.delete(backup, options)
}

/** Signs this browser in. */
export function setSessionCookies(
  auth: CookieConfig,
  cookies: Cookies,
  session: { token: string; maxAge: number },
): void {
  cookies.set(cookieName(auth, 'session'), session.token, { maxAge: session.maxAge })
  setSessionEpoch(auth, cookies, session)
}

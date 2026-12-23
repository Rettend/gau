import type { Mocked } from 'vite-plus/test'
import type { Auth, CreateAuthOptions } from '../src/core/createAuth'
import type { OAuthTransaction } from '../src/core/handlers/oauthTransaction'
import type { OAuth2Provider, OAuthProvider } from '../src/oauth'
import { expect, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../src/adapters'
import { createAuth } from '../src/core/createAuth'
import { cookieName, cookiePolicy, Cookies } from '../src/core/cookies'
import { storeOAuthTransaction } from '../src/core/handlers/oauthTransaction'
import { jwtVerify } from 'jose'

export const mockProvider: Mocked<OAuth2Provider<'mock'>> = {
  id: 'mock',
  kind: 'oauth2',
  getAuthorizationUrl: vi
    .fn()
    .mockResolvedValue(new URL('https://provider.com/auth')),
  validateCallback: vi
    .fn()
    .mockResolvedValue({
      user: {
        id: 'provider-user-id',
        name: 'Provider User',
        email: 'user@provider.com',
        emailVerified: true,
        avatar: 'https://avatar.url',
        raw: {},
      },
      tokens: {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        idToken: 'id-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        scope: 'read',
        tokenType: 'Bearer',
      },
    }),
  linkOnly: false,
}

export function setup(options: Partial<CreateAuthOptions<OAuthProvider[]>> = {}) {
  vi.clearAllMocks()
  mockProvider.getAuthorizationUrl.mockResolvedValue(new URL('https://provider.com/auth'))
  mockProvider.validateCallback.mockResolvedValue({
    user: { id: 'provider-user-id', name: 'Provider User', email: 'user@provider.com', emailVerified: true, avatar: 'https://avatar.url', raw: {} },
    tokens: {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      idToken: 'id-token',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      scope: 'read',
      tokenType: 'Bearer',
    },
  })

  const auth = createAuth({
    adapter: MemoryAdapter(),
    providers: [mockProvider],
    jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
    trustedOrigins: ['https://trusted.app.com'],
    ...options,
    session: { ttl: 3600, ...options.session },
  })

  return { auth, mockProvider }
}

export function readPageRedirect(html: string): string {
  return readAttribute(html, /\bdata-redirect-url="([^"]*)"/)
}

/** Where the page's "Go back" or "Continue" link leads. */
export function readPageLink(html: string): string {
  return readAttribute(html, /<a href="([^"]*)"/)
}

function readAttribute(html: string, pattern: RegExp): string {
  const value = pattern.exec(html)?.[1]
  if (value === undefined) throw new Error('Expected a redirect target on the auth page')
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#039': "'" }
  return value.replace(/&(amp|lt|gt|quot|#039);/g, (_, entity) => entities[entity]!)
}

export function readLinkConfirmation(html: string): { action: string, token: string } {
  const action = /<form method="post" action="([^"]*)"/.exec(html)?.[1]
  const token = /name="link_code" value="([^"]*)"/.exec(html)?.[1]
  if (!action || !token) throw new Error('Expected a link confirmation page')
  return { action, token }
}

/** Answers the link confirmation page like the browser would: a same-origin form post. */
export async function confirmLink(
  handler: (request: Request) => Promise<Response>,
  html: string,
  origin: string,
  choice: 'continue' | 'cancel' = 'continue',
  headers: Record<string, string> = {},
): Promise<Response> {
  const { action, token } = readLinkConfirmation(html)
  return handler(
    new Request(new URL(action, origin), {
      method: 'POST',
      headers: {
        Origin: origin,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/x-www-form-urlencoded',
        ...headers,
      },
      body: new URLSearchParams({ link_code: token, action: choice }),
    }),
  )
}

/** The provider URL a link start sends the browser to: a redirect, or the page after a confirmed link. */
export async function providerLocation(response: Response): Promise<string> {
  return response.status === 302 ? response.headers.get('Location')! : readPageRedirect(await response.text())
}

export const OAUTH_COOKIE_PREFIX = '__Host-gau-oauth-transaction-'
/** Matches the Set-Cookie of a started OAuth attempt, and of a finished one. */
export const startedOAuthCookie = expect.stringMatching(/^__Host-gau-oauth-transaction-[\w-]{16}=[^;]/)
export const clearedOAuthCookie = expect.stringMatching(/^__Host-gau-oauth-transaction-[\w-]{16}=; Max-Age=0/)

/** A callback state in the format Gau generates. */
export const STATE = 'state123'.padEnd(43, '-')

export function readOAuthCookie(response: Response, auth?: Auth): string {
  const prefix = auth ? cookieName(auth, 'oauth-transaction-') : OAUTH_COOKIE_PREFIX
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(prefix) && !value.includes('=; Max-Age=0'))
  if (!cookie) throw new Error('Expected an OAuth transaction cookie')
  return cookie.split(';', 1)[0]!
}

export async function bindOAuthCallback(
  auth: Auth,
  request: Request,
  overrides: Partial<OAuthTransaction> = {},
  extraCookie?: string,
): Promise<void> {
  const url = new URL(request.url)
  const providerId = url.pathname.split('/').at(-1)!
  const provider = auth.providerMap.get(providerId)
  if (!provider || !('getAuthorizationUrl' in provider)) throw new Error('Expected an OAuth provider')
  const cookies = new Cookies(new Map(), cookiePolicy(auth))
  await storeOAuthTransaction(auth, cookies, {
    providerId,
    state: url.searchParams.get('state')!,
    codeVerifier: 'pkce',
    redirectTo: '/',
    callbackUri: `${url.origin}${url.pathname}`,
    ...overrides,
  })
  const binding = readOAuthCookie(new Response(null, { headers: cookies.toHeaders() }), auth)
  request.headers.set('Cookie', extraCookie ? `${binding}; ${extraCookie}` : binding)
}

/** Reads a session token signed with HS256. */
export async function sessionClaims<T = Record<string, unknown>>(token: string, secret: string): Promise<T> {
  return (await jwtVerify<T>(token, new TextEncoder().encode(secret))).payload
}

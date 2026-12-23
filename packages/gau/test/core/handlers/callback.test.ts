import type { Auth } from '../../../src/core/createAuth'
import { authInternals } from '../../../src/core/authInternals'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters'
import { SESSION_COOKIE_NAME } from '../../../src/core/cookies'
import { createAuth } from '../../../src/core/createAuth'
import { ErrorCodes } from '../../../src/core/errors'
import { createHandler } from '../../../src/core/handler'
import { handleCallback } from '../../../src/core/handlers/callback'
import { handleToken } from '../../../src/core/handlers/token'
import {
  bindOAuthCallback,
  mockProvider,
  readPageLink,
  readPageRedirect,
  setup,
  clearedOAuthCookie,
  STATE,
} from '../../handler'
import { linkAccount } from '../../adapters/accounts'

const clientChallenge = 'a'.repeat(43)
/** Shares its cookie name with STATE. */
const OTHER_STATE = `${STATE.slice(0, -1)}x`

describe('callback handler', () => {
  let auth: Auth

  beforeEach(() => {
    ({ auth } = setup({ redirectSchemes: ['gau:'] }))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('should create a new user, link account, and set session cookie', async () => {
    const state = STATE
    const code = 'code123'
    const request = new Request(`http://localhost/api/auth/callback/mock?code=${code}&state=${state}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'uri' })

    const response = await handleCallback(request, auth, 'mock')

    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe('/')

    const cookies = response.headers.getSetCookie()
    expect(cookies.some((c) => c.startsWith(SESSION_COOKIE_NAME))).toBe(true)
    expect(cookies).toContainEqual(clearedOAuthCookie)

    const user = await auth.adapter.getUserByEmail('user@provider.com')
    expect(user).not.toBeNull()
    expect(user?.name).toBe('Provider User')
  })

  it('links to a verified existing user by normalized email by default', async () => {
    const existingUser = await auth.adapter.createUser({
      email: ' USER@PROVIDER.COM ',
      emailVerified: true,
      name: 'Existing User',
    })
    const state = STATE
    const code = 'code123'
    const request = new Request(`http://localhost/api/auth/callback/mock?code=${code}&state=${state}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'uri' })

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(302)

    const linkedUser = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(linkedUser).not.toBeNull()
    expect(linkedUser?.id).toBe(existingUser.id)
  })

  it('does not link to an existing user with an unverified email by default', async () => {
    const existingUser = await auth.adapter.createUser({
      email: 'user@provider.com',
      name: 'Existing User',
      emailVerified: false,
    })
    const state = STATE
    const code = 'code123'
    const request = new Request(`http://localhost/api/auth/callback/mock?code=${code}&state=${state}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'uri' })

    const response = await handleCallback(request, auth, 'mock')

    const linkedUser = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(response.status).toBe(409)
    const body = await response.text()
    expect(body).toContain(ErrorCodes.EMAIL_ALREADY_EXISTS)
    expect(body).toContain('Sign in to the existing account and link this provider.')
    expect(linkedUser).toBeNull()
    const updatedUser = await auth.adapter.getUser(existingUser.id)
    expect(updatedUser?.emailVerified).toBe(false)
  })

  it('should return 500 if user creation fails', async () => {
    vi.spyOn(auth.adapter, 'createUserWithAccount').mockRejectedValueOnce(new Error('DB error'))
    const state = STATE
    const code = 'code123'
    const request = new Request(`http://localhost/api/auth/callback/mock?code=${code}&state=${state}`)
    await bindOAuthCallback(auth, request)

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(500)
    expect(await response.text()).toContain(ErrorCodes.USER_CREATE_FAILED)
    expect(await auth.adapter.getUserByEmail('user@provider.com')).toBeNull()
  })

  it('should return 500 if account linking fails', async () => {
    const user = await auth.adapter.createUser({ email: 'user@provider.com', emailVerified: true })
    vi.spyOn(auth.adapter, 'commitSignIn').mockRejectedValueOnce(new Error('DB error'))
    const state = STATE
    const code = 'code123'
    const request = new Request(`http://localhost/api/auth/callback/mock?code=${code}&state=${state}`)
    await bindOAuthCallback(auth, request)

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(500)
    expect(await response.text()).toContain(ErrorCodes.ACCOUNT_LINK_FAILED)
    expect(await auth.adapter.getAccounts(user.id)).toEqual([])
  })

  it('reports an account that another user linked at the same time', async () => {
    const user = await auth.adapter.createUser({ email: 'user@provider.com', emailVerified: true })
    const other = await auth.adapter.createUser({})
    const commit = auth.adapter.commitSignIn
    vi.spyOn(auth.adapter, 'commitSignIn').mockImplementationOnce(async (write) => {
      await linkAccount(auth.adapter, { userId: other.id, provider: 'mock', providerAccountId: 'provider-user-id' })
      return commit(write)
    })
    const request = new Request(`http://localhost/api/auth/callback/mock?code=code123&state=${STATE}`)
    await bindOAuthCallback(auth, request)

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(409)
    expect(await response.text()).toContain(ErrorCodes.ACCOUNT_ALREADY_LINKED)
    expect(await auth.adapter.getAccounts(user.id)).toEqual([])
  })

  it('links a new account when the provider leaves out optional tokens', async () => {
    mockProvider.validateCallback.mockResolvedValueOnce({
      user: { id: 'provider-user-id', name: 'Provider User', email: 'user@provider.com', emailVerified: true, avatar: 'https://avatar.url', raw: {} },
      tokens: { accessToken: 'access-token' },
    })

    const state = STATE
    const request = new Request(`http://localhost/api/auth/callback/mock?code=code123&state=${state}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'uri' })

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(302)

    const user = await auth.adapter.getUserByEmail('user@provider.com')
    expect(await auth.adapter.getAccounts(user!.id)).toEqual([
      { userId: user!.id, type: 'oauth', provider: 'mock', providerAccountId: 'provider-user-id', accessToken: 'access-token', expiresAt: null },
    ])
  })

  it('links a new account when optional tokens are nullish', async () => {
    mockProvider.validateCallback.mockResolvedValueOnce({
      user: { id: 'provider-user-id', name: 'Provider User', email: 'user@provider.com', emailVerified: true, avatar: 'https://avatar.url', raw: {} },
      tokens: { accessToken: 'access-token', refreshToken: null, idToken: null, expiresAt: undefined, scope: null, tokenType: null },
    })

    const state = STATE
    const request = new Request(`http://localhost/api/auth/callback/mock?code=code123&state=${state}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'uri' })

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(302)

    const user = await auth.adapter.getUserByEmail('user@provider.com')
    expect(await auth.adapter.getAccounts(user!.id)).toEqual([
      { userId: user!.id, type: 'oauth', provider: 'mock', providerAccountId: 'provider-user-id', accessToken: 'access-token', expiresAt: null },
    ])
  })

  it('returns 409 when verified email linking is disabled', async () => {
    auth = setup({ linking: { byVerifiedEmail: false } }).auth
    await auth.adapter.createUser({ email: 'user@provider.com', name: 'Existing', emailVerified: true })

    const state = STATE
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'uri' })

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(409)
    expect(await response.text()).toContain(ErrorCodes.EMAIL_ALREADY_EXISTS)
    expect(await auth.adapter.getUserByAccount('mock', 'provider-user-id')).toBeNull()
  })

  it('stores null email when provider email is unverified to avoid unique collisions', async () => {
    const state = STATE
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'uri' })

    mockProvider.validateCallback.mockResolvedValueOnce({
      user: { id: 'provider-user-id', name: 'Provider User', email: 'unverified@example.com', emailVerified: false, avatar: 'https://avatar.url', raw: {} },
      tokens: {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        idToken: 'id-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        scope: 'read',
        tokenType: 'Bearer',
      },
    })

    const response = await handleCallback(request, auth, 'mock')
    expect([200, 302]).toContain(response.status)

    const linked = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(linked).not.toBeNull()
    const stored = await auth.adapter.getUser(linked!.id)
    expect(stored?.email ?? null).toBeNull()
  })

  it('creates and links by default when no existing user has the verified email', async () => {
    const state = STATE
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'uri' })

    const response = await handleCallback(request, auth, 'mock')
    expect([200, 302]).toContain(response.status)

    const linked = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(linked).not.toBeNull()
    expect(linked?.email).toBe('user@provider.com')
    expect(linked?.emailVerified).toBe(true)
  })

  it('refuses a missing verification claim for an address that belongs to a user', async () => {
    const existing = await auth.adapter.createUser({ email: 'user@provider.com', name: 'Exists', emailVerified: true })

    mockProvider.validateCallback.mockResolvedValueOnce({
      user: { id: 'provider-user-id', name: 'Provider User', email: 'user@provider.com', emailVerified: null, avatar: 'https://avatar.url', raw: {} },
      tokens: {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        idToken: 'id-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        scope: 'read',
        tokenType: 'Bearer',
      },
    })

    const state = STATE
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'uri' })

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(409)
    expect(await response.text()).toContain(ErrorCodes.EMAIL_ALREADY_EXISTS)
    expect(await auth.adapter.getUserByAccount('mock', 'provider-user-id')).toBeNull()
    expect(await auth.adapter.getAccounts(existing.id)).toEqual([])
  })

  it('refuses an unverified provider email that belongs to an unverified user', async () => {
    const existing = await auth.adapter.createUser({ email: 'user@provider.com', name: 'Exists', emailVerified: false })

    mockProvider.validateCallback.mockResolvedValueOnce({
      user: { id: 'provider-user-id', name: 'Provider User', email: 'user@provider.com', emailVerified: false, avatar: 'https://avatar.url', raw: {} },
      tokens: {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        idToken: 'id-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        scope: 'read',
        tokenType: 'Bearer',
      },
    })

    const state = STATE
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'uri' })

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(409)
    expect(await response.text()).toContain(ErrorCodes.EMAIL_ALREADY_EXISTS)
    expect(await auth.adapter.getUserByAccount('mock', 'provider-user-id')).toBeNull()
    expect(await auth.adapter.getAccounts(existing.id)).toEqual([])
  })

  it('signs in a linked account without storing a verified email that belongs to another user', async () => {
    const accountUser = await auth.adapter.createUser({ email: null, name: 'Google User', emailVerified: null })
    const emailUser = await auth.adapter.createUser({ email: 'user@provider.com', name: 'Email User', emailVerified: true })
    await linkAccount(auth.adapter, {
      userId: accountUser.id,
      provider: 'mock',
      providerAccountId: 'provider-user-id',
      accessToken: 'old-access-token',
    })

    const state = STATE
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'uri' })

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(302)
    expect(response.headers.getSetCookie().some(cookie => cookie.startsWith(SESSION_COOKIE_NAME))).toBe(true)
    expect(await auth.adapter.getAccounts(accountUser.id)).toMatchObject([{ accessToken: 'access-token' }])

    const linked = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(linked?.id).toBe(accountUser.id)

    const updatedAccountUser = await auth.adapter.getUser(accountUser.id)
    expect(updatedAccountUser?.email ?? null).toBeNull()
    expect(await auth.adapter.getUserByEmail('user@provider.com')).toMatchObject({ id: emailUser.id })
  })

  it('should return 400 if provider is not found during callback', async () => {
    const request = new Request(`http://localhost/api/auth/callback/unknown-provider?code=c&state=${STATE}`)
    await expect(handleCallback(request, auth, 'unknown-provider')).rejects.toMatchObject({
      code: ErrorCodes.PROVIDER_NOT_FOUND,
    })
  })

  it.each([true, false])(
    'reports a provider error to onError and the log, not to the browser (with state: %s)',
    async (withState) => {
      const onError = vi.fn()
      auth = setup({ hooks: { onError } }).auth
      const url = new URL(
        'http://localhost/api/auth/callback/mock?error=invalid_request&error_description=The%20redirect%20URI%20is%20wrong',
      )
      if (withState) url.searchParams.set('state', STATE)
      const request = new Request(url)
      if (withState) await bindOAuthCallback(auth, request, { state: STATE, redirectTo: '/dashboard' })
      const response = await createHandler(auth)(request)
      expect(response.status).toBe(400)
      const html = await response.text()
      expect(html).toContain('The provider could not complete the sign-in.')
      expect(html).not.toMatch(/invalid_request|redirect URI/)
      expect(readPageLink(html)).toBe(withState ? '/dashboard' : '/')
      const { error } = onError.mock.calls[0]![0]
      expect(error).toMatchObject({ code: ErrorCodes.TOKEN_INVALID })
      expect(error.cause.message).toBe('mock returned the error "invalid_request": "The redirect URI is wrong"')
      expect(error.cause.cause.message).toBe('mock returned the error "invalid_request"')
    },
  )

  it('reports a callback without a code as an error', async () => {
    const onError = vi.fn()
    auth = setup({ hooks: { onError } }).auth
    const response = await createHandler(auth)(new Request('http://localhost/api/auth/callback/mock'))
    expect(response.status).toBe(400)
    expect(await response.text()).toContain(ErrorCodes.TOKEN_INVALID)
    expect(onError.mock.calls[0]![0].error.cause.message).toBe('mock returned no authorization code')
  })

  it('shows the cancelled page when the provider sends no state', async () => {
    const request = new Request('http://localhost/api/auth/callback/mock?error=access_denied')
    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
    const html = await response.text()
    expect(readPageRedirect(html)).toBe('/')
  })

  it.each([
    ['https://evil.example', STATE, 200, '/'],
    ['/dashboard', OTHER_STATE, 403, '/'],
    ['/dashboard', STATE, 200, '/dashboard'],
  ] as const)(
    'uses only a safe redirect from a verified transaction on cancellation (%s, %s)',
    async (redirectTo, state, status, expected) => {
      const request = new Request(`http://localhost/api/auth/callback/mock?error=access_denied&state=${STATE}`)
      await bindOAuthCallback(auth, request, { state, redirectTo })
      const response = await createHandler(auth)(request)
      expect(response.status).toBe(status)
      expect(readPageLink(await response.text())).toBe(expected)
    },
  )

  it('does not return to the redirect target on CSRF mismatch', async () => {
    auth = setup({ errorRedirect: '/auth/error' }).auth
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { state: OTHER_STATE, redirectTo: '/dashboard' })
    const response = await createHandler(auth)(request)
    expect(response.status).toBe(302)
    const errorUrl = new URL(response.headers.get('Location')!, request.url)
    expect(errorUrl.searchParams.get('code')).toBe('CSRF_INVALID')
    expect(errorUrl.searchParams.get('redirect')).toBe('/')
    expect(mockProvider.validateCallback).not.toHaveBeenCalled()
  })

  it.each([
    ['https://evil.example', '/'],
    ['/dashboard', '/dashboard'],
  ])('validates the verified transaction redirect before a PKCE error: %s', async (redirectTo, expected) => {
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { redirectTo, codeVerifier: undefined })
    const response = await createHandler(auth)(request)
    expect(response.status).toBe(400)
    const html = await response.text()
    expect(html).toContain('PKCE_MISSING')
    expect(readPageLink(html)).toBe(expected)
  })

  it.each(['https://evil.example', '/.//evil.example', '/%2f%2fevil.example'])(
    'ignores an unsafe transaction redirect on success: %s',
    async (redirectTo) => {
      const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
      await bindOAuthCallback(auth, request, { redirectTo })
      const response = await createHandler(auth)(request)
      expect(response.status).toBe(302)
      expect(response.headers.get('Location')).toBe('/')
      expect(mockProvider.validateCallback).toHaveBeenCalledOnce()
    },
  )

  it('should return 403 for invalid CSRF token', async () => {
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { state: OTHER_STATE })
    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(403)
    expect(await response.text()).toContain(ErrorCodes.CSRF_INVALID)
  })

  it('should return 400 for missing PKCE verifier', async () => {
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { codeVerifier: undefined })
    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(400)
    expect(await response.text()).toContain(ErrorCodes.PKCE_MISSING)
  })

  it('rejects a state suffix attached to an otherwise matching state', async () => {
    const state = `${STATE}.not-base64`
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, request, { state: STATE })

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(403)
    expect(readPageLink(await response.text())).toBe('/')
    expect(mockProvider.validateCallback).not.toHaveBeenCalled()
  })

  it('should return HTML for mobile redirects', async () => {
    auth = setup({ trustedOrigins: ['https://mobile.app'] }).auth
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { redirectTo: 'https://mobile.app/callback', clientChallenge })

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toContain('text/html')

    const html = await response.text()
    expect(readPageRedirect(html)).toMatch(/^https:\/\/mobile\.app\/callback\?code=/)
  })

  it('should return HTML for desktop/mobile redirects', async () => {
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { redirectTo: 'gau://callback', clientChallenge })

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toContain('text/html')

    const html = await response.text()
    expect(readPageRedirect(html)).toMatch(/^gau:\/\/callback\?code=/)
    expect(html).toContain('window.location.href = url;')
  })

  it('should require a client challenge for token-style redirects', async () => {
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { redirectTo: 'gau://callback' })

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(400)
    expect(await response.text()).toContain(ErrorCodes.PKCE_CHALLENGE_MISSING)
    expect(await auth.adapter.getUserByEmail('user@provider.com')).toBeNull()
  })

  it('returns only the client user on redirect=false, not provider tokens or unknown user columns', async () => {
    const user = await auth.adapter.createUser({
      ...{ passwordHash: 'private-hash' },
      email: 'user@provider.com',
      sessionVersion: 4,
    })
    await linkAccount(auth.adapter, {
      userId: user.id,
      provider: 'mock',
      providerAccountId: 'provider-user-id',
      accessToken: 'old-token',
    })
    const state = STATE
    const code = 'code123'
    const request = new Request(`http://localhost/api/auth/callback/mock?code=${code}&state=${state}&redirect=false`)
    await bindOAuthCallback(auth, request)

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.user).toBeDefined()
    expect(body.user.email).toBe('user@provider.com')
    expect(Object.keys(body)).toEqual(['user'])
    expect(body.user).not.toHaveProperty('accounts')
    expect(body.user).not.toHaveProperty('passwordHash')
    expect(body.user).not.toHaveProperty('sessionVersion')
    expect(JSON.stringify(body)).not.toMatch(/access-token|refresh-token|id-token|old-token|private-hash/)
  })

  it('clears the transaction and refuses to link if the starting session is absent', async () => {
    const user = await auth.adapter.createUser({})
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { linkUserId: user.id, callbackUri: 'uri', clientChallenge })
    const response = await handleCallback(request, auth, 'mock')

    // Challenge flows report post-verification failures to the client redirect target.
    expect(response.status).toBe(302)
    expect(new URL(response.headers.get('Location')!).searchParams.get('error')).toBe(ErrorCodes.UNAUTHORIZED)
    expect(response.headers.getSetCookie()).toEqual([clearedOAuthCookie])
    expect(mockProvider.validateCallback).not.toHaveBeenCalled()
    expect(await auth.adapter.getAccounts(user.id)).toEqual([])
  })

  it('passes callbackUri from the transaction to provider.validateCallback', async () => {
    const state = STATE
    const code = 'code123'
    const request = new Request(`http://localhost/api/auth/callback/mock?code=${code}&state=${state}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'app://custom-callback' })

    await handleCallback(request, auth, 'mock')
    const validateArgs = mockProvider.validateCallback.mock.calls.at(-1)
    expect(validateArgs?.[0]).toMatchObject({ callbackUri: 'app://custom-callback', request, state, code, codeVerifier: 'pkce' })
  })

  it('passes only the transaction context to the provider', async () => {
    const state = STATE
    const code = 'code123'
    const encoded = btoa(JSON.stringify({ overrides: { tenant: 'ignored', prompt: 'none' } }))
    const request = new Request(`http://localhost/api/auth/callback/mock?code=${code}&state=${state}&profile=work`)
    await bindOAuthCallback(auth, request, { callbackUri: 'app://cb' }, `__gau-provider-options=${encoded}`)

    await handleCallback(request, auth, 'mock')
    const context = mockProvider.validateCallback.mock.calls.at(-1)![0]
    expect(Object.keys(context).sort()).toEqual(['callbackUri', 'code', 'codeVerifier', 'request', 'state'])
    expect(context.callbackUri).toBe('app://cb')
  })

  describe('session strategy', () => {
    it('should force token strategy for same-origin when strategy is "token"', async () => {
      auth = createAuth({
        adapter: MemoryAdapter(),
        providers: [mockProvider],
        jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
        session: { ttl: 3600, strategy: 'token' },
      })

      const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
      await bindOAuthCallback(auth, request, { redirectTo: '/dashboard', clientChallenge })

      const response = await handleCallback(request, auth, 'mock')
      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toContain('text/html')
      const html = await response.text()
      expect(readPageRedirect(html)).toMatch(/^http:\/\/localhost\/dashboard\?code=/)
    })

    it('should force cookie strategy for cross-origin when strategy is "cookie"', async () => {
      auth = createAuth({
        adapter: MemoryAdapter(),
        providers: [mockProvider],
        jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
        session: { ttl: 3600, strategy: 'cookie' },
        trustedOrigins: ['https://trusted.app.com'],
      })

      const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
      await bindOAuthCallback(auth, request, { redirectTo: 'https://trusted.app.com/callback' })

      const response = await handleCallback(request, auth, 'mock')
      expect(response.status).toBe(302)
      expect(response.headers.get('Location')).toBe('https://trusted.app.com/callback')
      const cookies = response.headers.getSetCookie()
      expect(cookies.some(c => c.startsWith(SESSION_COOKIE_NAME))).toBe(true)
    })
  })

  it('should return an auth code in the deep link when the transaction has a client challenge', async () => {
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { redirectTo: 'gau://callback', clientChallenge })

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toContain('text/html')

    const html = await response.text()
    expect(readPageRedirect(html)).toMatch(/^gau:\/\/callback\?code=/)
    expect(html).not.toContain('#token=')

    const cookies = response.headers.getSetCookie()
    expect(cookies).toContainEqual(clearedOAuthCookie)
  })

  describe('native loopback callbacks (RFC 8252 §7.3)', () => {
    const loopback = 'http://127.0.0.1:49152/gau/callback?state=client-state'

    beforeEach(() => {
      ({ auth } = setup({ redirectSchemes: ['gau:'], allowLoopbackRedirects: true }))
    })

    it.each([loopback, 'http://[::1]:49152/gau/callback?state=client-state'])(
      'redirects a completed challenge flow to the loopback URL with an exchange code: %s',
      async (redirectTo) => {
        const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
        await bindOAuthCallback(auth, request, { redirectTo, clientChallenge })

        const response = await handleCallback(request, auth, 'mock')
        expect(response.status).toBe(200)
        const destination = new URL(readPageRedirect(await response.text()))
        expect(destination.pathname).toBe('/gau/callback')
        expect(destination.searchParams.get('state')).toBe('client-state')
        expect(destination.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{43}$/)
        expect(response.headers.getSetCookie().some((cookie) => cookie.startsWith(`${SESSION_COOKIE_NAME}=`))).toBe(
          false,
        )
      },
    )

    it.each([
      ['error=access_denied&', ErrorCodes.OAUTH_CANCELLED, 'access_denied'],
      ['error=server_error&', ErrorCodes.TOKEN_INVALID, ErrorCodes.TOKEN_INVALID],
      ['', ErrorCodes.TOKEN_INVALID, ErrorCodes.TOKEN_INVALID],
    ])('sends a provider answer without a code to the loopback URL as an error: %s', async (query, code, error) => {
      const request = new Request(`http://localhost/api/auth/callback/mock?${query}state=${STATE}`)
      const onError = vi.fn()
      auth = setup({ hooks: { onError }, allowLoopbackRedirects: true }).auth
      await bindOAuthCallback(auth, request, { redirectTo: loopback, clientChallenge })

      const response = await handleCallback(request, auth, 'mock')
      expect(onError).toHaveBeenCalledExactlyOnceWith({
        request,
        error: expect.objectContaining({ code }),
      })
      expect(response.status).toBe(302)
      const destination = new URL(response.headers.get('Location')!)
      expect(destination.origin).toBe('http://127.0.0.1:49152')
      expect(destination.pathname).toBe('/gau/callback')
      expect(destination.searchParams.get('state')).toBe('client-state')
      expect(destination.searchParams.get('error')).toBe(error)
      expect(destination.searchParams.has('code')).toBe(false)
      expect(response.headers.getSetCookie()).toEqual([clearedOAuthCookie])
      expect(mockProvider.validateCallback).not.toHaveBeenCalled()
    })

    it('redirects a custom-scheme challenge cancel with error=access_denied', async () => {
      const request = new Request(`http://localhost/api/auth/callback/mock?error=access_denied&state=${STATE}`)
      await bindOAuthCallback(auth, request, { redirectTo: 'gau://callback?state=client-state', clientChallenge })

      const response = await handleCallback(request, auth, 'mock')
      expect(response.status).toBe(302)
      const location = response.headers.get('Location')!
      expect(location.startsWith('gau://callback?')).toBe(true)
      expect(new URL(location).searchParams.get('error')).toBe('access_denied')
      expect(new URL(location).searchParams.get('state')).toBe('client-state')
    })

    it('redirects a failure after verification to the loopback URL with the gau error code', async () => {
      const cause = new Error('provider unavailable')
      mockProvider.validateCallback.mockRejectedValueOnce(cause)
      const onError = vi.fn(() => Response.redirect('https://untrusted.example'))
      auth = setup({ hooks: { onError }, allowLoopbackRedirects: true }).auth
      const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
      await bindOAuthCallback(auth, request, { redirectTo: `${loopback}&code=stale`, clientChallenge })

      const response = await createHandler(auth)(request)
      expect(onError).toHaveBeenCalledExactlyOnceWith({
        request, error: expect.objectContaining({ code: ErrorCodes.TOKEN_INVALID, cause }),
      })
      expect(response.status).toBe(302)
      const destination = new URL(response.headers.get('Location')!)
      expect(destination.origin).toBe('http://127.0.0.1:49152')
      expect(destination.searchParams.get('error')).toBe(ErrorCodes.TOKEN_INVALID)
      expect(destination.searchParams.get('state')).toBe('client-state')
      expect(destination.searchParams.has('code')).toBe(false)
    })

    it('keeps the browser fallback for an unverified transaction even with a client challenge', async () => {
      const request = new Request(`http://localhost/api/auth/callback/mock?error=access_denied&state=${STATE}`)
      await bindOAuthCallback(auth, request, { state: OTHER_STATE, redirectTo: loopback, clientChallenge })

      const response = await createHandler(auth)(request)
      expect(response.status).toBe(403)
      const html = await response.text()
      expect(html).toContain(ErrorCodes.CSRF_INVALID)
      expect(readPageLink(html)).toBe('/')
    })

    it('keeps the cancelled page for browser flows without a client challenge', async () => {
      const request = new Request(`http://localhost/api/auth/callback/mock?error=access_denied&state=${STATE}`)
      await bindOAuthCallback(auth, request, { redirectTo: '/dashboard' })

      const response = await handleCallback(request, auth, 'mock')
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(readPageRedirect(html)).toBe('/dashboard')
    })
  })

  it.each(['native', 'cross-host', 'web-token'])(
    'issues only an opaque exchange code, not a session, during an OAuth callback (%s)', async (flow) => {
      const verifier = 'legacy-desktop-verifier'.padEnd(43, 'a')
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
      const challenge = btoa(String.fromCharCode(...hash)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
      const redirectTo = flow === 'native' ? 'gau://callback' : flow === 'cross-host' ? 'https://trusted.app.com/callback' : '/dashboard'
      if (flow === 'web-token') auth = setup({ session: { strategy: 'token' } }).auth
      const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
      await bindOAuthCallback(auth, request, { redirectTo, clientChallenge: challenge })
      const mintSession = vi.spyOn(authInternals(auth).kit, 'mintSession')
      const response = await handleCallback(request, auth, 'mock')
      expect(response.status).toBe(200)
      expect(mintSession).not.toHaveBeenCalled()
      expect(response.headers.getSetCookie().some(cookie => cookie.startsWith(`${SESSION_COOKIE_NAME}=`))).toBe(false)
      const html = await response.text()
      const destination = new URL(readPageRedirect(html))
      const code = destination.searchParams.get('code')!
      expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(await auth.verifyJWT(code)).toBeNull()
      const exchangeRequest = () => new Request('http://localhost/api/auth/token', {
        method: 'POST', body: JSON.stringify({ code, codeVerifier: verifier }),
      })
      const token = (await (await handleToken(exchangeRequest(), auth)).json()).token
      const user = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
      expect((await auth.validateSession(token))?.user?.id).toBe(user!.id)
      expect(mintSession).toHaveBeenCalledExactlyOnceWith(user)
      await expect(handleToken(exchangeRequest(), auth)).rejects.toMatchObject({ code: ErrorCodes.TOKEN_EXPIRED })
    },
  )
})

describe('callback session cookie lifetime', () => {
  const secret = 'test-auth-secret-at-least-32-bytes'

  beforeEach(() => {
    setup()
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function sessionCookie(auth: Auth) {
    const request = new Request(`http://localhost/api/auth/callback/mock?code=code123&state=${STATE}`)
    await bindOAuthCallback(auth, request, { callbackUri: 'uri' })
    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(302)
    return response.headers.getSetCookie().find(cookie => cookie.startsWith(`${SESSION_COOKIE_NAME}=`))
  }

  it('writes a 400-day cookie when session.ttl is 0', async () => {
    const auth = createAuth({ adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret }, session: { ttl: 0 } })
    expect(await sessionCookie(auth)).toContain('Max-Age=34560000;')
  })

  it('caps the cookie at a plugin expiry', async () => {
    const deadline = Math.floor(Date.now() / 1000) + 90
    const auth = createAuth({
      adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret }, session: { ttl: 3600 },
      plugins: [{ id: 'cap', session: { maxExpiry: () => deadline } }],
    })
    expect(await sessionCookie(auth)).toContain('Max-Age=90;')
  })
})

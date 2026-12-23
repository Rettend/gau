import type { Auth } from '../../../src/core/createAuth'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { SESSION_COOKIE_NAME } from '../../../src/core/cookies'
import { ErrorCodes } from '../../../src/core/errors'
import { createAuth } from '../../../src/core/createAuth'
import { toClientSession } from '../../../src'
import { MemoryAdapter } from '../../../src/adapters/memory'
import { handleSignIn, handleSignOut } from '../../../src/core/handlers/login'
import { createHandler } from '../../../src/core/handler'
import { GitHub } from '../../../src/oauth'
import {
  mockProvider,
  OAUTH_COOKIE_PREFIX,
  readOAuthCookie,
  readPageRedirect,
  setup,
  startedOAuthCookie,
} from '../../handler'
import { linkAccount } from '../../adapters/accounts'

describe('login handlers', () => {
  let auth: Auth

  beforeEach(() => {
    ({ auth } = setup())
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('handleSignIn', () => {
    it('should redirect to provider auth URL and set cookies', async () => {
      const request = new Request('http://localhost/api/auth/mock')
      const response = await handleSignIn(request, auth, 'mock')

      expect(response.status).toBe(302)
      expect(response.headers.get('Location')).toBe('https://provider.com/auth')

      const cookies = response.headers.getSetCookie()
      expect(cookies).toEqual([startedOAuthCookie])
      expect(cookies[0]).toMatch(/Max-Age=600.*Path=\/.*HttpOnly.*Secure.*SameSite=Lax/)
    })

    it.each([2, 3])('keeps up to two other unfinished attempts (%i pending)', async (count) => {
      const names = Array.from({ length: count }, (_, index) => `${OAUTH_COOKIE_PREFIX}${String(index).repeat(16)}`)
      const request = new Request('http://localhost/api/auth/mock', {
        headers: { Cookie: [...names, 'other'].map((name) => `${name}=pending`).join('; ') },
      })
      const cookies = (await handleSignIn(request, auth, 'mock')).headers.getSetCookie()

      expect(
        cookies.filter((cookie) => cookie.includes('=; Max-Age=0')).map((cookie) => cookie.split('=', 1)[0]),
      ).toEqual(count > 2 ? names : [])
      expect(cookies.at(-1)).toEqual(startedOAuthCookie)
    })

    it('should handle redirectTo parameter', async () => {
      const request = new Request('http://localhost/api/auth/mock?redirectTo=/dashboard')
      const response = await handleSignIn(request, auth, 'mock')

      const { state } = mockProvider.getAuthorizationUrl.mock.calls[0][0]
      expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/)
      const callback = await createHandler(auth)(new Request(`http://localhost/api/auth/callback/mock?error=access_denied&state=${state}`, {
        headers: { Cookie: readOAuthCookie(response) },
      }))
      expect(readPageRedirect(await callback.text())).toBe('/dashboard')
    })

    it('ignores callbackUri and profile query parameters', async () => {
      auth = setup({ providers: [{ ...mockProvider, redirectUri: 'https://app.example/callback' }] }).auth
      const response = await handleSignIn(
        new Request(`http://localhost/api/auth/mock?callbackUri=${encodeURIComponent('https://evil.example/callback')}&profile=work`), auth, 'mock',
      )
      expect(response.status).toBe(302)
      expect(mockProvider.getAuthorizationUrl).toHaveBeenCalledOnce()
      const context = mockProvider.getAuthorizationUrl.mock.calls[0]![0]
      expect(context.callbackUri).toBe('https://app.example/callback')
      expect(Object.keys(context).sort()).toEqual(['callbackUri', 'codeVerifier', 'params', 'request', 'state'])
    })

    it('uses the server-configured callback URI with a built-in OAuth provider', async () => {
      const redirectUri = 'https://app.example/custom/github'
      auth = setup({ providers: [GitHub({ clientId: 'test-id', clientSecret: 'test-secret', redirectUri })] }).auth
      for (const query of ['', `?callbackUri=${encodeURIComponent('https://evil.example/callback')}`]) {
        const response = await handleSignIn(new Request(`https://app.example/api/auth/github${query}`), auth, 'github')
        expect(response.status).toBe(302)
        expect(new URL(response.headers.get('Location')!).searchParams.get('redirect_uri')).toBe(redirectUri)
      }
    })

    it('builds the default OAuth callback from baseURL, not request or forwarded hosts', async () => {
      const auth = createAuth({
        adapter: MemoryAdapter(),
        providers: [GitHub({ clientId: 'test-id', clientSecret: 'test-secret' })],
        baseURL: 'https://app.example/prefix',
        jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
      })
      const response = await handleSignIn(new Request('http://spoof.example/api/auth/github', {
        headers: { Host: 'spoof.example', 'X-Forwarded-Host': 'forwarded.example' },
      }), auth, 'github')
      expect(response.status).toBe(302)
      expect(new URL(response.headers.get('Location')!).searchParams.get('redirect_uri')).toBe(
        'https://app.example/prefix/api/auth/callback/github',
      )
    })

    it('should return JSON with auth URL if redirect=false', async () => {
      const request = new Request('http://localhost/api/auth/mock?redirect=false')
      const response = await handleSignIn(request, auth, 'mock')
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.url).toBe('https://provider.com/auth')
      expect(response.headers.has('Set-Cookie')).toBe(true)
    })

    it('should return 500 if auth URL cannot be created', async () => {
      mockProvider.getAuthorizationUrl.mockRejectedValueOnce(new Error('failed to create URL'))
      const request = new Request('http://localhost/api/auth/mock')
      await expect(handleSignIn(request, auth, 'mock')).rejects.toMatchObject({
        code: ErrorCodes.AUTHORIZATION_URL_FAILED,
        status: 500,
      })
    })

    it.each([
      '//invalid-url',
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      ' javascript:alert(1)',
      '\x01javascript:alert(1)',
      'data:text/html,example',
      'gau://oauth/callback',
      '',
    ])('rejects invalid or unconfigured redirectTo values: %j', async (redirectTo) => {
      const request = new Request(`http://localhost/api/auth/mock?redirectTo=${encodeURIComponent(redirectTo)}`)
      await expect(handleSignIn(request, auth, 'mock')).rejects.toMatchObject({
        code: ErrorCodes.INVALID_REDIRECT_URL,
      })
      expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
    })

    it('should return 400 for untrusted redirectTo host', async () => {
      const request = new Request('http://localhost/api/auth/mock?redirectTo=https://evil.com')
      await expect(handleSignIn(request, auth, 'mock')).rejects.toMatchObject({
        code: ErrorCodes.INVALID_REDIRECT_URL,
      })
    })

    it('should allow trusted redirectTo host', async () => {
      const request = new Request(`http://localhost/api/auth/mock?redirectTo=https://trusted.app.com/profile&code_challenge=${'a'.repeat(43)}`)
      const response = await handleSignIn(request, auth, 'mock')
      expect(response.status).toBe(302)
    })

    it('should allow same-host redirectTo', async () => {
      const request = new Request('http://localhost/api/auth/mock?redirectTo=/profile')
      const response = await handleSignIn(request, auth, 'mock')
      expect(response.status).toBe(302)
    })

    describe('foreign redirect targets with a client code_challenge', () => {
      const challenge = 'A'.repeat(43)
      const start = (auth: Auth, redirectTo: string) => handleSignIn(new Request(
        `https://app.example/api/auth/mock?redirectTo=${encodeURIComponent(redirectTo)}&code_challenge=${challenge}`,
      ), auth, 'mock')
      const configure = (options: object) => createAuth({
        adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret: 'test-auth-secret-at-least-32-bytes' }, ...options,
      })

      it.each([
        ['the default configuration', {}],
        ['CORS disabled', { cors: false }],
        ['development', { development: true }],
        ['other trusted origins', { trustedOrigins: ['https://app.example.com', 'http://tauri.localhost', 'tauri://localhost'] }],
        ['redirect schemes', { redirectSchemes: ['myapp:'] }],
      ])('rejects the redirect at sign-in start with %s', async (_, options) => {
        await expect(start(configure(options), 'https://attacker.example/steal')).rejects.toMatchObject({
          code: ErrorCodes.INVALID_REDIRECT_URL,
        })
        expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
      })

      it('accepts the redirect only when the origin is listed in trustedOrigins', async () => {
        const response = await start(configure({ trustedOrigins: ['https://attacker.example'] }), 'https://attacker.example/steal')
        expect(response.status).toBe(302)
      })
    })

    it.each([
      ['a token session', 'token', '/profile'],
      ['another host', 'auto', 'https://trusted.app.com/profile'],
    ] as const)('requires a client challenge before leaving for the provider: %s', async (_name, strategy, redirectTo) => {
      auth = setup({ session: { strategy } }).auth
      const request = new Request(`http://localhost/api/auth/mock?redirectTo=${encodeURIComponent(redirectTo)}`)
      await expect(handleSignIn(request, auth, 'mock')).rejects.toMatchObject({ code: ErrorCodes.PKCE_CHALLENGE_MISSING })
      expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
    })

    it('should return 400 for a provider that does not exist', async () => {
      const request = new Request('http://localhost/api/auth/non-existent-provider')
      await expect(handleSignIn(request, auth, 'non-existent-provider')).rejects.toMatchObject({
        code: ErrorCodes.PROVIDER_NOT_FOUND,
      })
    })

    it('should block sign-in when provider is link-only', async () => {
      auth = setup({ providers: [{ ...mockProvider, linkOnly: true }] }).auth

      const request = new Request('http://localhost/api/auth/mock')
      await expect(handleSignIn(request, auth, 'mock')).rejects.toMatchObject({
        code: ErrorCodes.LINK_ONLY_PROVIDER,
        status: 400,
      })
    })

    describe('native loopback redirects (RFC 8252 §7.3)', () => {
      const challenge = 'a'.repeat(43)

      beforeEach(() => {
        ({ auth } = setup({ allowLoopbackRedirects: true }))
      })

      it.each([
        'http://127.0.0.1:49152/gau/callback',
        'http://[::1]:49152/gau/callback',
      ])('rejects a loopback redirectTo unless allowLoopbackRedirects is set: %s', async (redirectTo) => {
        auth = setup().auth
        const request = new Request(`http://localhost/api/auth/mock?redirectTo=${encodeURIComponent(redirectTo)}&code_challenge=${challenge}`)
        await expect(handleSignIn(request, auth, 'mock')).rejects.toMatchObject({
          code: ErrorCodes.INVALID_REDIRECT_URL,
        })
        expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
      })

      it.each([
        'http://127.0.0.1:49152/gau/callback',
        'http://127.0.0.1:1/gau/callback?state=client-state',
        'http://[::1]:49152/gau/callback',
      ])('accepts a loopback redirectTo with a client challenge: %s', async (redirectTo) => {
        const request = new Request(`http://localhost/api/auth/mock?redirectTo=${encodeURIComponent(redirectTo)}&code_challenge=${challenge}`)
        const response = await handleSignIn(request, auth, 'mock')
        expect(response.status).toBe(302)
      })

      it.each([
        'http://127.0.0.1:49152/gau/callback',
        'http://[::1]:49152/gau/callback',
      ])('rejects a loopback redirectTo without a client challenge: %s', async (redirectTo) => {
        const request = new Request(`http://localhost/api/auth/mock?redirectTo=${encodeURIComponent(redirectTo)}`)
        await expect(handleSignIn(request, auth, 'mock')).rejects.toMatchObject({
          code: ErrorCodes.PKCE_CHALLENGE_MISSING,
        })
        expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
      })

      it.each([
        'http://localhost:123/gau/callback',
        'http://127.0.0.1.evil.example:123/gau/callback',
        'http://user@127.0.0.1:1/gau/callback',
        'http://127.0.0.1/gau/callback',
      ])('rejects loopback lookalikes even with a client challenge: %s', async (redirectTo) => {
        const request = new Request(`http://localhost/api/auth/mock?redirectTo=${encodeURIComponent(redirectTo)}&code_challenge=${challenge}`)
        await expect(handleSignIn(request, auth, 'mock')).rejects.toMatchObject({
          code: ErrorCodes.INVALID_REDIRECT_URL,
        })
      })

      it('does not allow https loopback redirects with a client challenge (plain http only)', async () => {
        const request = new Request(`http://localhost/api/auth/mock?redirectTo=${encodeURIComponent('https://127.0.0.1:1/gau/callback')}&code_challenge=${challenge}`)
        await expect(handleSignIn(request, auth, 'mock')).rejects.toMatchObject({
          code: ErrorCodes.INVALID_REDIRECT_URL,
        })
      })
    })

    it('forwards the query prompt without a separate options cookie', async () => {
      const request = new Request('http://localhost/api/auth/mock?prompt=login&redirect=false')
      const response = await handleSignIn(request, auth, 'mock')

      expect(response.status).toBe(200)
      const options = mockProvider.getAuthorizationUrl.mock.calls.at(-1)?.[0]
      expect(options?.params).toEqual({ prompt: 'login' })

      expect(response.headers.getSetCookie()).toEqual([startedOAuthCookie])
    })
  })

  describe('handleSignOut', () => {
    it.each(['//localhost/dashboard', '/.//dashboard', 'http://localhost//dashboard', 'https://localhost/dashboard'])(
      'rejects ambiguous and cross-origin sign-out redirects: %s',
      async (redirectTo) => {
        const request = new Request(`http://localhost/api/auth/signout?redirectTo=${encodeURIComponent(redirectTo)}`, {
          method: 'POST',
        })
        await expect(handleSignOut(request, auth)).rejects.toMatchObject({ code: ErrorCodes.INVALID_REDIRECT_URL })
      },
    )

    it('builds the sign-out redirect from baseURL, not the internal request URL', async () => {
      const auth = createAuth({
        adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
        baseURL: 'https://app.example/prefix',
      })
      const request = new Request('http://internal:3000/api/auth/signout?redirectTo=/', { method: 'POST' })
      const response = await handleSignOut(request, auth)
      expect(response.status).toBe(303)
      expect(response.headers.get('Location')).toBe('https://app.example/')
      await expect(handleSignOut(new Request(`http://internal:3000/api/auth/signout?redirectTo=${encodeURIComponent('http://internal:3000/')}`, {
        method: 'POST',
      }), auth)).rejects.toMatchObject({ code: ErrorCodes.INVALID_REDIRECT_URL })
    })

    it('should clear the session cookie', async () => {
      const request = new Request('http://localhost/api/auth/signout', {
        method: 'POST',
      })
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=some-token`)

      const response = await handleSignOut(request, auth)

      expect(response.status).toBe(200)
      const data = await response.json()
      expect(data.message).toBe('Signed out')

      const cookieHeader = response.headers.getSetCookie().find(cookie => cookie.startsWith(`${SESSION_COOKIE_NAME}=`))
      expect(cookieHeader).toContain(`${SESSION_COOKIE_NAME}=;`)
      expect(cookieHeader).toContain('Max-Age=0')
      expect(cookieHeader).toContain('SameSite=Lax')
      expect(cookieHeader).toContain('Secure')
    })

    it('should clear the session cookie in development mode', async () => {
      auth = setup({ development: true }).auth
      const sessionName = '__gau-session-token'
      const request = new Request('http://localhost/api/auth/signout', {
        method: 'POST',
      })
      request.headers.set('Cookie', `${sessionName}=some-token`)

      const response = await handleSignOut(request, auth)

      expect(response.status).toBe(200)
      const data = await response.json()
      expect(data.message).toBe('Signed out')

      const cookieHeader = response.headers.getSetCookie().find(cookie => cookie.startsWith(`${sessionName}=`))
      expect(cookieHeader).toContain(`${sessionName}=;`)
      expect(cookieHeader).toContain('Max-Age=0')
      expect(cookieHeader).toContain('SameSite=Lax')
      expect(cookieHeader).not.toContain('Secure')
    })

    it('clears every unfinished attempt', async () => {
      const request = new Request('http://localhost/api/auth/signout', {
        method: 'POST',
      })
      request.headers.set(
        'Cookie',
        `${SESSION_COOKIE_NAME}=some-token; ${OAUTH_COOKIE_PREFIX}${'a'.repeat(16)}=x; ${OAUTH_COOKIE_PREFIX}${'b'.repeat(16)}=x`,
      )

      const response = await handleSignOut(request, auth)

      const cookies = response.headers.getSetCookie()
      for (const id of ['a', 'b'])
        expect(cookies).toContainEqual(expect.stringContaining(`${OAUTH_COOKIE_PREFIX}${id.repeat(16)}=; Max-Age=0`))
    })

    it('should sign out even with no session', async () => {
      const request = new Request('http://localhost/api/auth/signout', {
        method: 'POST',
      })
      const response = await handleSignOut(request, auth)
      expect(response.status).toBe(200)
      const data = await response.json()
      expect(data.message).toBe('Signed out')
    })

    it.each([false, true])('observes sign-out with one validation (everywhere=%s)', async (everywhere) => {
      const onError = vi.fn()
      const onSignOut = vi.fn<NonNullable<Auth['hooks']['onSignOut']>>()
      auth = setup({ hooks: { onError, onSignOut } }).auth
      const user = await auth.adapter.createUser({})
      await linkAccount(auth.adapter, { userId: user.id, provider: 'mock', providerAccountId: '123', accessToken: 'secret' })
      const { token } = await auth.issueSession(user.id, { data: { privateClaim: 'secret' } })
      const request = new Request(`http://localhost/api/auth/signout?everywhere=${everywhere}`, {
        method: 'POST', headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` },
      })
      const validate = vi.spyOn(auth, 'validateSession')
      const cause = new Error('observer failed')
      onSignOut.mockImplementation(async (context) => {
        expect(context.auth).toBe(auth)
        expect(context.request).toBe(request)
        expect(validate).toHaveBeenCalledTimes(everywhere ? 1 : 0)
        expect(context.cookies.toHeaders().getSetCookie()).toContainEqual(expect.stringContaining(`${SESSION_COOKIE_NAME}=;`))
        const server = await context.getServerSession()
        const client = toClientSession(server, context.auth)
        expect(client.user?.id).toBe(user.id)
        expect(client.session).not.toHaveProperty('privateClaim')
        expect(client.accounts).toEqual([{ provider: 'mock', providerAccountId: '123', canUnlink: false }])
        expect(server?.session.privateClaim).toBe('secret')
        expect(server?.accounts[0]?.accessToken).toBe('secret')
        expect(await context.getServerSession()).toBe(server)
        context.cookies.set('signed-out', 'yes')
        throw cause
      })

      const response = await handleSignOut(request, auth)
      expect(response.status).toBe(200)
      expect(onSignOut).toHaveBeenCalledOnce()
      expect(validate).toHaveBeenCalledExactlyOnceWith(token)
      expect(onError).toHaveBeenCalledExactlyOnceWith({
        error: expect.objectContaining({ code: ErrorCodes.AUTH_HOOK_FAILED, cause }), request,
      })
      expect(response.headers.getSetCookie()).toContainEqual(expect.stringContaining('signed-out=yes'))
      if (everywhere) expect(await auth.validateSession(token)).toBeNull()
    })
  })
})

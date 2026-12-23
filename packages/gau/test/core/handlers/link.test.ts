import type { Auth } from '../../../src/core/createAuth'
import type { OAuthProvider } from '../../../src/oauth'
import { authInternals } from '../../../src/core/authInternals'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { SESSION_COOKIE_NAME } from '../../../src/core/cookies'
import { ErrorCodes } from '../../../src/core/errors'
import { handleLink, handleUnlink } from '../../../src/core/handlers/link'
import { readOAuthCookie, readPageRedirect, setup, startedOAuthCookie } from '../../handler'
import { MemoryAdapter } from '../../../src/adapters/memory'
import { createAuth } from '../../../src/core/createAuth'
import { createHandler } from '../../../src/core/handler'
import { linkAccount } from '../../adapters/accounts'

describe('link handler', () => {
  let auth: Auth<OAuthProvider[]>
  let mockProvider: ReturnType<typeof setup>['mockProvider']

  beforeEach(() => {
    ({ auth, mockProvider } = setup())
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('handleLink', () => {
    it('redirects with a transaction cookie that does not contain the session token', async () => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const sessionToken = (await auth.issueSession(user.id)).token
      const request = new Request('http://localhost/api/auth/link/mock')
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)

      const response = await handleLink(request, auth, 'mock')

      expect(response.status).toBe(302)
      expect(response.headers.get('Location')).toBe('https://provider.com/auth')

      const cookies = response.headers.getSetCookie()
      expect(cookies).toEqual([startedOAuthCookie])
      expect(cookies[0]).not.toContain(sessionToken)
    })

    it('should work with Authorization header', async () => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const sessionToken = (await auth.issueSession(user.id)).token
      const request = new Request('http://localhost/api/auth/link/mock')
      request.headers.set('Authorization', `Bearer ${sessionToken}`)

      const response = await handleLink(request, auth, 'mock')

      expect(response.status).toBe(302)
    })

    it('rejects a valid session JWT supplied only in the query', async () => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const sessionToken = (await auth.issueSession(user.id)).token
      const request = new Request(`http://localhost/api/auth/link/mock?token=${sessionToken}`)

      const response = await createHandler(auth)(request)
      expect(response.status).toBe(401)
      expect(response.headers.getSetCookie()).toEqual([])
      expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
    })

    it('should return 401 for no session token', async () => {
      const request = new Request('http://localhost/api/auth/link/mock')

      await expect(handleLink(request, auth, 'mock')).rejects.toMatchObject({
        code: ErrorCodes.UNAUTHORIZED,
      })
    })

    it('should return 401 for invalid session token', async () => {
      const request = new Request('http://localhost/api/auth/link/mock')
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=invalid-token`)

      await expect(handleLink(request, auth, 'mock')).rejects.toMatchObject({
        code: ErrorCodes.UNAUTHORIZED,
      })
    })

    it('should return JSON with auth URL when redirect=false', async () => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const sessionToken = (await auth.issueSession(user.id)).token
      const request = new Request('http://localhost/api/auth/link/mock?redirect=false')
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)

      const response = await handleLink(request, auth, 'mock')

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.url).toBe('https://provider.com/auth')

      const cookies = response.headers.getSetCookie()
      expect(cookies).toEqual([startedOAuthCookie])
    })

    it('should redirect to a trusted redirectTo URL', async () => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const sessionToken = (await auth.issueSession(user.id)).token
      const request = new Request('http://localhost/api/auth/link/mock?redirectTo=https://trusted.app.com/profile')
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)

      const response = await handleLink(request, auth, 'mock')

      expect(response.status).toBe(302)
      expect(response.headers.get('Location')).toBe('https://provider.com/auth')

      expect(mockProvider.getAuthorizationUrl).toHaveBeenCalled()
      const { state } = mockProvider.getAuthorizationUrl.mock.calls[0]![0]
      expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/)
      const callback = await createHandler(auth)(new Request(`http://localhost/api/auth/callback/mock?error=access_denied&state=${state}`, {
        headers: { Cookie: `${readOAuthCookie(response)}; ${SESSION_COOKIE_NAME}=${sessionToken}` },
      }))
      expect(readPageRedirect(await callback.text())).toBe('https://trusted.app.com/profile')
    })

    it.each(['expired', 'wrong provider', 'concurrent'])('protects bearer link navigation codes: %s', async (kind) => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const token = (await auth.issueSession(user.id)).token
      const response = await handleLink(new Request('http://localhost/api/auth/link/mock?redirect=false', {
        headers: { Authorization: `Bearer ${token}` },
      }), auth, 'mock')
      const { url } = await response.json()
      if (kind === 'expired') {
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000 + 1)
        await expect(handleLink(new Request(url), auth, 'mock')).rejects.toMatchObject({
          code: ErrorCodes.UNAUTHORIZED,
        })
      } else if (kind === 'wrong provider') {
        await expect(handleLink(new Request(url), auth, 'other')).rejects.toMatchObject({
          code: ErrorCodes.UNAUTHORIZED,
        })
      } else {
        const headers = { Cookie: `${SESSION_COOKIE_NAME}=${token}` }
        const results = await Promise.allSettled([
          handleLink(new Request(url, { headers }), auth, 'mock'),
          handleLink(new Request(url, { headers }), auth, 'mock'),
        ])
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
        expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
      }
    })

    it.each(['different user', 'same user', 'no browser session'])(
      'opens a bearer handoff in a browser with %s',
      async (kind) => {
        const user = await auth.adapter.createUser({ name: 'App user' })
        const other = await auth.adapter.createUser({ name: 'Browser user' })
        const response = await handleLink(
          new Request('http://localhost/api/auth/link/mock?redirect=false', {
            headers: { Authorization: `Bearer ${(await auth.issueSession(user.id)).token}` },
          }),
          auth,
          'mock',
        )
        const { url } = await response.json()
        const browserUser = kind === 'different user' ? other : kind === 'same user' ? user : undefined
        const headers: Record<string, string> = browserUser
          ? { Cookie: `${SESSION_COOKIE_NAME}=${(await auth.issueSession(browserUser.id)).token}` }
          : {}
        const set = vi.spyOn(auth.adapter.verification, 'set')
        if (kind === 'different user') {
          await expect(handleLink(new Request(url, { headers }), auth, 'mock')).rejects.toMatchObject({
            code: ErrorCodes.FORBIDDEN,
            status: 403,
          })
          expect(set).not.toHaveBeenCalled()
          expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
          return
        }
        const opened = await handleLink(new Request(url, { headers }), auth, 'mock')
        if (kind === 'no browser session') {
          // Without the account's own session the browser has to confirm first; nothing starts yet.
          expect(opened.status).toBe(200)
          expect(await opened.text()).toContain('App user')
          expect(opened.headers.getSetCookie()).toEqual([])
          expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
          return
        }
        expect(opened.status).toBe(302)
        expect(opened.headers.getSetCookie()).toEqual([startedOAuthCookie])
      },
    )

    it('starts and finishes a native link without a client challenge', async () => {
      auth = setup({ redirectSchemes: ['gau:'] }).auth
      const user = await auth.adapter.createUser({ name: 'Linker' })
      const sessionToken = (await auth.issueSession(user.id)).token
      const handler = createHandler(auth)
      const redirectTo = 'gau://oauth/callback'
      const start = await handler(new Request(`http://localhost/api/auth/link/mock?redirectTo=${encodeURIComponent(redirectTo)}`, {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${sessionToken}` },
      }))
      expect(start.status).toBe(302)
      const { state } = mockProvider.getAuthorizationUrl.mock.calls[0]![0]
      const callback = await handler(new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`, {
        headers: { Cookie: `${readOAuthCookie(start)}; ${SESSION_COOKIE_NAME}=${sessionToken}` },
      }))
      expect(callback.status).toBe(302)
      expect(callback.headers.get('Location')).toBe(`${redirectTo}?linked=mock`)
      expect(await auth.adapter.getUserByAccount('mock', 'provider-user-id')).toMatchObject({ id: user.id })
    })

    it('refuses a cross-site link start that uses the session cookie', async () => {
      const user = await auth.adapter.createUser({ name: 'Victim' })
      const sessionToken = (await auth.issueSession(user.id)).token
      const response = await createHandler(auth)(new Request('http://localhost/api/auth/link/mock', {
        headers: {
          'Cookie': `${SESSION_COOKIE_NAME}=${sessionToken}`,
          'Sec-Fetch-Site': 'cross-site',
          'Sec-Fetch-Mode': 'navigate',
          'Accept': 'text/html',
        },
      }))

      expect(response.status).toBe(403)
      expect(response.headers.get('Content-Type')).toContain('text/html')
      expect(await response.text()).toContain(ErrorCodes.FORBIDDEN)
      expect(response.headers.getSetCookie()).toEqual([])
      expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
    })

    it.each([
      ['same-origin', [], 302],
      ['none', [], 302],
      [null, [], 302],
      ['same-site', [], 403],
      ['same-site', ['https://app.test', 'tauri://localhost'], 403],
      ['same-site', ['https://app.example.com'], 302],
    ])(
      'answers a cookie link start with Sec-Fetch-Site %s and trustedOrigins %j with %i',
      async (site, trustedOrigins, status) => {
        auth = setup({ baseURL: 'https://app.test', trustedOrigins }).auth
        const user = await auth.adapter.createUser({ name: 'Linker' })
        const sessionToken = (await auth.issueSession(user.id)).token
        const headers: Record<string, string> = { Cookie: `${SESSION_COOKIE_NAME}=${sessionToken}` }
        if (site) headers['Sec-Fetch-Site'] = site
        const response = await createHandler(auth)(new Request('http://localhost/api/auth/link/mock', { headers }))

        expect(response.status).toBe(status)
        expect(mockProvider.getAuthorizationUrl).toHaveBeenCalledTimes(status === 302 ? 1 : 0)
      },
    )

    it('lets a bearer link start from another site', async () => {
      const user = await auth.adapter.createUser({ name: 'Linker' })
      const sessionToken = (await auth.issueSession(user.id)).token
      const response = await createHandler(auth)(new Request('http://localhost/api/auth/link/mock?redirect=false', {
        headers: { 'Authorization': `Bearer ${sessionToken}`, 'Sec-Fetch-Site': 'cross-site' },
      }))

      expect(response.status).toBe(200)
      expect((await response.json()).url).toContain('link_code=')
    })

    it.each(['cookie', 'native', 'token'])('keeps the current session after a finished link (%s)', async (kind) => {
      auth = setup({ session: { strategy: kind === 'token' ? 'token' : 'auto' }, redirectSchemes: ['gau:'] }).auth
      const user = await auth.adapter.createUser({ name: 'Linker' })
      const sessionToken = (await auth.issueSession(user.id)).token
      const handler = createHandler(auth)
      const verifier = 'native-link-verifier'
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
      const challenge = btoa(String.fromCharCode(...hash)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
      const query = kind === 'native' ? `?redirectTo=${encodeURIComponent('gau://oauth/callback?state=client')}&code_challenge=${challenge}` : '?redirectTo=/settings'
      const start = await handler(new Request(`http://localhost/api/auth/link/mock${query}`, {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${sessionToken}` },
      }))
      const { state } = mockProvider.getAuthorizationUrl.mock.calls[0]![0]
      const set = vi.spyOn(auth.adapter.verification, 'set')
      const mintSession = vi.spyOn(authInternals(auth).kit, 'mintSession')
      const callback = await handler(new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`, {
        headers: { Cookie: `${readOAuthCookie(start)}; ${SESSION_COOKIE_NAME}=${sessionToken}` },
      }))
      expect(await auth.adapter.getUserByAccount('mock', 'provider-user-id')).toMatchObject({ id: user.id })
      expect(mintSession).not.toHaveBeenCalled()
      expect(set).not.toHaveBeenCalled()
      expect(callback.headers.getSetCookie().some(cookie => cookie.startsWith(`${SESSION_COOKIE_NAME}=`))).toBe(false)
      if (kind === 'native')
        expect(readPageRedirect(await callback.text())).toBe('gau://oauth/callback?state=client&linked=mock')
      else if (kind === 'token')
        expect(callback.headers.get('Location')).toBe('http://localhost/settings?linked=mock')
      else
        expect(callback.headers.get('Location')).toBe('/settings')
    })

    it('should reject an untrusted redirectTo URL', async () => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const sessionToken = (await auth.issueSession(user.id)).token
      const request = new Request('http://localhost/api/auth/link/mock?redirectTo=http://untrusted.app.com/profile')
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)

      await expect(handleLink(request, auth, 'mock')).rejects.toMatchObject({
        code: ErrorCodes.INVALID_REDIRECT_URL,
      })
    })

    it('should reject a protocol-relative redirectTo URL', async () => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const sessionToken = (await auth.issueSession(user.id)).token
      const request = new Request('http://localhost/api/auth/link/mock?redirectTo=//untrusted.app.com/profile')
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)

      await expect(handleLink(request, auth, 'mock')).rejects.toMatchObject({
        code: ErrorCodes.INVALID_REDIRECT_URL,
      })
    })

    it('should allow linking even if provider is link-only', async () => {
      auth = setup({ providers: [{ ...mockProvider, linkOnly: true }] }).auth
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const sessionToken = (await auth.issueSession(user.id)).token
      const request = new Request('http://localhost/api/auth/link/mock')
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)

      const response = await handleLink(request, auth, 'mock')
      expect(response.status).toBe(302)
    })
  })

  describe('handleUnlink', () => {
    beforeEach(() => {
      auth = createAuth({
        adapter: MemoryAdapter(),
        providers: [mockProvider, { ...mockProvider, id: 'other-provider' }],
        jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      })
    })
    it('refuses to choose between multiple accounts for the same provider', async () => {
      const user = await auth.adapter.createUser({})
      const token = (await auth.issueSession(user.id)).token
      const account = { userId: user.id, provider: 'mock' }
      vi.spyOn(auth.adapter, 'getAccounts').mockResolvedValue([{ ...account, providerAccountId: 'first' }, { ...account, providerAccountId: 'second' }])
      const unlink = vi.spyOn(auth.adapter, 'unlinkAccount')
      const request = new Request('http://localhost/api/auth/unlink/mock', {
        method: 'POST', headers: { Authorization: `Bearer ${token}` },
      })
      await expect(handleUnlink(request, auth, 'mock')).rejects.toMatchObject({ code: ErrorCodes.INVALID_REQUEST })
      expect(unlink).not.toHaveBeenCalled()
    })

    it('should unlink account successfully', async () => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const sessionToken = (await auth.issueSession(user.id)).token

      await linkAccount(auth.adapter, {
        userId: user.id,
        provider: 'mock',
        providerAccountId: 'mock-account-id',
      })
      await linkAccount(auth.adapter, {
        userId: user.id,
        provider: 'other-provider',
        providerAccountId: 'other-account-id',
      })

      const request = new Request('http://localhost/api/auth/unlink/mock', {
        method: 'POST',
      })
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)

      const response = await handleUnlink(request, auth, 'mock')

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.message).toBe('Account unlinked successfully')

      const accounts = await auth.adapter.getAccounts(user.id)
      expect(accounts.length).toBe(1)
      expect(accounts[0]?.provider).toBe('other-provider')
    })

    it('should work with Authorization header', async () => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const sessionToken = (await auth.issueSession(user.id)).token

      await linkAccount(auth.adapter, {
        userId: user.id,
        provider: 'mock',
        providerAccountId: 'mock-account-id',
      })
      await linkAccount(auth.adapter, {
        userId: user.id,
        provider: 'other-provider',
        providerAccountId: 'other-account-id',
      })

      const request = new Request('http://localhost/api/auth/unlink/mock', {
        method: 'POST',
      })
      request.headers.set('Authorization', `Bearer ${sessionToken}`)

      const response = await handleUnlink(request, auth, 'mock')

      expect(response.status).toBe(200)
    })

    it('should return 401 for no session token', async () => {
      const request = new Request('http://localhost/api/auth/unlink/mock', {
        method: 'POST',
      })

      await expect(handleUnlink(request, auth, 'mock')).rejects.toMatchObject({
        code: ErrorCodes.UNAUTHORIZED,
      })
    })

    it('should return 401 for invalid session token', async () => {
      const request = new Request('http://localhost/api/auth/unlink/mock', {
        method: 'POST',
      })
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=invalid-token`)

      await expect(handleUnlink(request, auth, 'mock')).rejects.toMatchObject({
        code: ErrorCodes.UNAUTHORIZED,
      })
    })

    it('should return 400 when trying to unlink the last account', async () => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const sessionToken = (await auth.issueSession(user.id)).token

      await linkAccount(auth.adapter, {
        userId: user.id,
        provider: 'mock',
        providerAccountId: 'mock-account-id',
      })

      const request = new Request('http://localhost/api/auth/unlink/mock', {
        method: 'POST',
      })
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)

      await expect(handleUnlink(request, auth, 'mock')).rejects.toMatchObject({
        code: ErrorCodes.CANNOT_UNLINK_LAST_ACCOUNT,
      })
    })

    it('should return 400 when trying to unlink non-existent provider', async () => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const sessionToken = (await auth.issueSession(user.id)).token

      await linkAccount(auth.adapter, {
        userId: user.id,
        provider: 'other-provider',
        providerAccountId: 'other-account-id',
      })
      await linkAccount(auth.adapter, {
        userId: user.id,
        provider: 'another-provider',
        providerAccountId: 'another-account-id',
      })

      const request = new Request('http://localhost/api/auth/unlink/mock', {
        method: 'POST',
      })
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)

      await expect(handleUnlink(request, auth, 'mock')).rejects.toMatchObject({
        code: ErrorCodes.ACCOUNT_NOT_LINKED,
      })
    })

    it('retains the email address but clears verification after unlinking', async () => {
      const user = await auth.adapter.createUser({
        name: 'Test User',
        email: 'test@example.com',
        emailVerified: true,
      })
      const sessionToken = (await auth.issueSession(user.id)).token

      await linkAccount(auth.adapter, {
        userId: user.id,
        provider: 'mock',
        providerAccountId: 'mock-account-id',
      })
      await linkAccount(auth.adapter, {
        userId: user.id,
        provider: 'other-provider',
        providerAccountId: 'other-account-id',
      })

      const request = new Request('http://localhost/api/auth/unlink/mock', {
        method: 'POST',
      })
      request.headers.set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)

      const response = await handleUnlink(request, auth, 'mock')

      expect(response.status).toBe(200)

      const updatedUser = await auth.adapter.getUser(user.id)
      expect(updatedUser?.email).toBe('test@example.com')
      expect(updatedUser?.emailVerified).toBe(false)
    })
  })
})

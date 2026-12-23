import type { Auth } from '../../../src/core/createAuth'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters/memory'
import { SESSION_COOKIE_NAME } from '../../../src/core/cookies'
import { ErrorCodes } from '../../../src/core/errors'
import { createHandler } from '../../../src/core/handler'
import { handleSession } from '../../../src/core/handlers/session'
import { createAuth, toClientSession } from '../../../src'
import { createWebAuth } from '../../../src/core/webAuth'
import { mockProvider, setup } from '../../handler'
import { linkAccount } from '../../adapters/accounts'

describe('session handler', () => {
  let auth: Auth

  beforeEach(() => {
    ({ auth } = setup())
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('should return session data for a valid token', async () => {
    const user = await auth.adapter.createUser({ name: 'Test User' })
    const sessionToken = (await auth.issueSession(user.id)).token
    const request = new Request('http://localhost/api/auth/session', {
      headers: { Authorization: `Bearer ${sessionToken}` },
    })

    const response = await handleSession(request, auth)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.user!.id).toBe(user.id)
    expect(data.session!.sub).toBe(user.id)
  })

  it('should return session data for a valid cookie', async () => {
    const user = await auth.adapter.createUser({ name: 'Test User' })
    const sessionToken = (await auth.issueSession(user.id)).token
    const request = new Request('http://localhost/api/auth/session', {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${sessionToken}` },
    })

    const response = await handleSession(request, auth)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.user!.id).toBe(user.id)
  })

  it('returns account labels, not tokens, unknown user fields, or custom JWT claims', async () => {
    const user = await auth.adapter.createUser({ ...{ passwordHash: 'private-hash' }, name: 'Test User', sessionVersion: 7 })
    await linkAccount(auth.adapter, {
      userId: user.id, provider: 'mock', providerAccountId: 'public-id',
      accessToken: 'secret-access', refreshToken: 'secret-refresh', idToken: 'secret-id',
    })
    const token = (await auth.issueSession(user.id, { data: { privateClaim: 'secret-claim' } })).token
    const server = await auth.validateSession(token)
    expect(server).toMatchObject({
      user: { passwordHash: 'private-hash', sessionVersion: 7 },
      session: { sub: user.id, privateClaim: 'secret-claim' },
      accounts: [{ accessToken: 'secret-access' }],
    })
    expect(server?.session).not.toHaveProperty('id')
    expect(JSON.stringify(server)).not.toContain(token)
    const response = await handleSession(new Request('https://app.example/api/auth/session', {
      headers: { Authorization: `Bearer ${token}` },
    }), auth)
    const body = await response.json()
    expect(response.status).toBe(200)
    expect(body.accounts).toEqual([{ provider: 'mock', providerAccountId: 'public-id', canUnlink: false }])
    expect(body.session).toEqual({ sub: user.id, iat: expect.any(Number), exp: expect.any(Number) })
    expect(body.user).not.toHaveProperty('sessionVersion')
    expect(JSON.stringify(body)).not.toMatch(/secret-|private-hash/)
  })

  it('projects sign-in, link and unlink options consistently over HTTP and SSR', async () => {
    const adapter = MemoryAdapter()
    const configured = createAuth({
      adapter,
      providers: [
        mockProvider,
        { ...mockProvider, id: 'required', linkOnly: true },
        { ...mockProvider, id: 'extra', linkOnly: true },
        { ...mockProvider, id: 'backup' },
      ],
      linking: { preventUnlink: ['required'] },
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
    })
    const web = createWebAuth(configured)
    const url = 'http://localhost/api/auth/session'
    const providers = ['mock', 'backup']
    const guest = { user: null, session: null, accounts: null, providers, linkProviders: [] }
    expect(await (await web.handle(new Request(url))).json()).toEqual(guest)
    expect(await web.getSession(new Request(url))).toEqual(guest)

    const user = await adapter.createUser({})
    const link = (provider: string) => linkAccount(adapter, { userId: user.id, provider, providerAccountId: provider })
    await link('mock')
    await link('required')
    const { token } = await configured.issueSession(user.id)
    const request = () => new Request(url, { headers: { Authorization: `Bearer ${token}` } })
    const options = {
      providers,
      linkProviders: ['extra', 'backup'],
      accounts: [{ provider: 'mock', canUnlink: false }, { provider: 'required', canUnlink: false }],
    }
    expect(await web.getSession(request())).toMatchObject(options)
    expect(await (await web.handle(request())).json()).toMatchObject(options)

    await link('extra')
    await link('backup')
    const session = await web.getSession(request())
    expectTypeOf(session.providers).toEqualTypeOf<('mock' | 'backup')[]>()
    expectTypeOf(session.linkProviders).toEqualTypeOf<('mock' | 'required' | 'extra' | 'backup')[]>()
    expect(session.linkProviders).toEqual([])
    expect(session.accounts).toMatchObject([
      { provider: 'mock', canUnlink: true },
      { provider: 'required', canUnlink: false },
      { provider: 'extra', canUnlink: true },
      { provider: 'backup', canUnlink: true },
    ])
  })

  it('disables unlinking when the route cannot select a unique account', () => {
    const session = toClientSession({
      user: { id: '1', sessionVersion: 0 },
      session: { sub: '1' },
      accounts: ['a', 'b'].map(providerAccountId => ({ userId: '1', provider: 'mock', providerAccountId })),
    }, auth)
    expect(session.linkProviders).toEqual([])
    expect(session.accounts).toMatchObject([{ canUnlink: false }, { canUnlink: false }])
  })

  it('should return 401 for an invalid session token', async () => {
    const request = new Request('http://localhost/api/auth/session', {
      headers: { Authorization: 'Bearer invalid-token' },
    })
    const onError = vi.fn()
    ;({ auth } = setup({ hooks: { onError } }))
    const response = await handleSession(request, auth)
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({
      error: { code: ErrorCodes.SESSION_INVALID, message: 'Invalid session' },
      ...toClientSession(null, auth),
    })
    expect(onError).toHaveBeenCalledExactlyOnceWith({
      error: expect.objectContaining({ code: ErrorCodes.SESSION_INVALID }),
      request,
    })
  })

  it.each(['Cookie', 'Authorization'])('sets no cookie when the token in %s is invalid', async (header) => {
    const request = new Request('http://localhost/api/auth/session', {
      headers: { [header]: header === 'Cookie' ? `${SESSION_COOKIE_NAME}=invalid-token` : 'Bearer invalid-token' },
    })
    const response = await createHandler(auth)(request)

    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: ErrorCodes.SESSION_INVALID } })
    expect(response.headers.getSetCookie()).toEqual([])
  })

  describe('refresh', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    async function halfwayToken() {
      vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z'), toFake: ['Date'] })
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const { token } = await auth.issueSession(user.id)
      vi.setSystemTime(new Date('2026-01-01T00:31:00Z'))
      return { user, token }
    }

    it('sends a refreshed bearer token in X-Refreshed-Token once half the lifetime has passed', async () => {
      const { user, token } = await halfwayToken()
      const response = await createHandler(auth)(new Request('http://localhost/api/auth/session', {
        headers: { Authorization: `Bearer ${token}` },
      }))

      expect(response.status).toBe(200)
      expect((await response.json()).user.id).toBe(user.id)
      const refreshed = response.headers.get('X-Refreshed-Token')
      expect(refreshed).toBeTruthy()
      expect(refreshed).not.toBe(token)
      expect(response.headers.getSetCookie()).toEqual([])
      expect(response.headers.get('Cache-Control')).toContain('no-store')
      const session = await auth.validateSession(refreshed!)
      expect(session?.user?.id).toBe(user.id)
      expect(session?.session?.exp).toBe(Math.floor(Date.now() / 1000) + 3600)
    })

    it('returns the claims of the refreshed session without another database read', async () => {
      ;({ auth } = setup({ session: { ttl: 100, refresh: { threshold: 0, ttl: 800 } } }))
      const user = await auth.adapter.createUser({})
      const { token } = await auth.issueSession(user.id)
      const reads = vi.spyOn(auth.adapter, 'getUser')
      const response = await createHandler(auth)(new Request('http://localhost/api/auth/session', {
        headers: { Authorization: `Bearer ${token}` },
      }))
      const { session } = await response.json()
      expect(session.exp - session.iat).toBe(800)
      expect(reads).toHaveBeenCalledOnce()
      expect(session.exp).toBe((await auth.validateSession(response.headers.get('X-Refreshed-Token')!))?.session.exp)
    })

    it('does not refresh a session that never expires', async () => {
      ;({ auth } = setup({ session: { ttl: 0, refresh: { threshold: 0 } } }))
      const { token } = await auth.issueSession((await auth.adapter.createUser({})).id)
      const response = await createHandler(auth)(new Request('http://localhost/api/auth/session', {
        headers: { Authorization: `Bearer ${token}` },
      }))
      expect(response.status).toBe(200)
      expect(response.headers.has('X-Refreshed-Token')).toBe(false)
      expect(await auth.refreshSession(token)).not.toBeNull()
    })

    it('sets a refreshed cookie for a cookie session', async () => {
      const { token } = await halfwayToken()
      const response = await createHandler(auth)(new Request('http://localhost/api/auth/session', {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` },
      }))

      expect(response.status).toBe(200)
      expect(response.headers.has('X-Refreshed-Token')).toBe(false)
      const cookies = response.headers.getSetCookie()
      expect(cookies).toHaveLength(1)
      expect(cookies[0]).toMatch(new RegExp(`^${SESSION_COOKIE_NAME}=`))
      expect(cookies[0]).not.toContain(token)
    })

    it('does not refresh a session in the first half of its lifetime', async () => {
      const user = await auth.adapter.createUser({ name: 'Test User' })
      const { token } = await auth.issueSession(user.id)
      const refresh = vi.spyOn(auth, 'refreshSession')
      const response = await createHandler(auth)(new Request('http://localhost/api/auth/session', {
        headers: { Authorization: `Bearer ${token}` },
      }))

      expect(response.status).toBe(200)
      expect(refresh).toHaveBeenCalledOnce()
      expect(response.headers.has('X-Refreshed-Token')).toBe(false)
    })

    it('refreshes once when the middleware also handles the request', async () => {
      const { token } = await halfwayToken()
      const refresh = vi.spyOn(auth, 'refreshSession')
      const web = createWebAuth(auth)
      const request = new Request('http://localhost/api/auth/session', {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` },
      })

      const response = await web.refresh(request, () => web.handle(request))

      expect(refresh).toHaveBeenCalledOnce()
      expect(response.headers.getSetCookie().filter(cookie => cookie.startsWith(`${SESSION_COOKIE_NAME}=`))).toHaveLength(1)
    })

    it('exposes X-Refreshed-Token to trusted origins', async () => {
      const { token } = await halfwayToken()
      const response = await createHandler(auth)(new Request('http://localhost/api/auth/session', {
        headers: { Authorization: `Bearer ${token}`, Origin: 'https://trusted.app.com' },
      }))

      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://trusted.app.com')
      expect(response.headers.get('Access-Control-Expose-Headers')).toBe('X-Refreshed-Token')
      expect(response.headers.get('X-Refreshed-Token')).toBeTruthy()
    })
  })

  it('keeps the session when a plugin or the database cannot answer', async () => {
    const verify = vi.fn(() => true)
    const configured = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
      plugins: [{ id: 'test', session: { verify } }],
    })
    const handler = createHandler(configured)
    const user = await configured.adapter.createUser({})
    const { token } = await configured.issueSession(user.id)
    const read = () =>
      handler(
        new Request('http://localhost/api/auth/session', { headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` } }),
      )
    vi.spyOn(console, 'error').mockImplementation(() => {})

    verify.mockImplementationOnce(() => {
      throw new Error('timeout')
    })
    const failed = await read()
    expect(failed.status).toBe(500)
    expect(await failed.json()).toMatchObject({ error: { code: ErrorCodes.SESSION_VALIDATION_FAILED } })
    expect(failed.headers.getSetCookie()).toEqual([])
    verify.mockImplementationOnce(() => {
      throw new Error('timeout')
    })
    await expect(configured.refreshSession(token)).rejects.toMatchObject({ code: ErrorCodes.SESSION_VALIDATION_FAILED })
    vi.spyOn(configured.adapter, 'getUserAndAccounts').mockRejectedValueOnce(new Error('timeout'))
    await expect(configured.validateSession(token)).rejects.toMatchObject({
      code: ErrorCodes.SESSION_VALIDATION_FAILED,
    })

    expect((await read()).status).toBe(200)
    verify.mockReturnValueOnce(false)
    expect((await read()).status).toBe(401)
  })

  it('should return 500 if session validation throws', async () => {
    const user = await auth.adapter.createUser({ name: 'Test User' })
    const sessionToken = (await auth.issueSession(user.id)).token
    vi.spyOn(auth.adapter, 'getUserAndAccounts').mockRejectedValueOnce(new Error('Internal Server Error'))

    const request = new Request('http://localhost/api/auth/session', {
      headers: { Authorization: `Bearer ${sessionToken}` },
    })
    await expect(handleSession(request, auth)).rejects.toMatchObject({
      code: ErrorCodes.SESSION_VALIDATION_FAILED,
      status: 500,
    })
  })
})

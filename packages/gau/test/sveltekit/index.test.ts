import type { RequestEvent } from '@sveltejs/kit'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { REFRESHED_TOKEN_HEADER } from '../../src'
import { SESSION_COOKIE_NAME } from '../../src/core/cookies'
import { SvelteKitAuth } from '../../src/sveltekit/index'

const mockAuth = {
  providerMap: new Map(),
  plugins: [],
  signJWT: vi.fn(),
  validateSession: vi.fn(),
  refreshSession: vi.fn(),
  basePath: '/api/auth',
  cookieOptions: {},
  session: { ttl: 604800, strategy: 'auto', refresh: { threshold: 0.5 } },
  development: false,
} as any

vi.mock('../../src/core/handler', () => ({
  createHandler: vi.fn(() => (request: Request) => new Response(`Handled by core for ${request.method}`)),
}))

describe('svelteKitAuth', () => {
  afterEach(() => {
    mockAuth.providerMap = new Map()
    vi.clearAllMocks()
  })

  it('should return GET, POST, and OPTIONS handlers', () => {
    const { GET, POST, OPTIONS } = SvelteKitAuth(mockAuth)
    expect(GET).toBeInstanceOf(Function)
    expect(POST).toBeInstanceOf(Function)
    expect(OPTIONS).toBeInstanceOf(Function)
  })

  it('returns the session accessors next to the hook', async () => {
    const { getSession, getServerSession } = SvelteKitAuth(mockAuth)
    const request = new Request('http://localhost/')
    expect(await getServerSession(request)).toBeNull()
    expect(await getSession(request)).toMatchObject({ user: null, accounts: null })
  })

  it('handlers should call the core handler', async () => {
    const { GET, POST, OPTIONS } = SvelteKitAuth(mockAuth)
    const request = new Request('http://localhost/api/auth/github')
    const getResponse = await GET({ request } as RequestEvent)
    expect(await getResponse.text()).toBe('Handled by core for GET')

    const postResponse = await POST({ request: new Request('http://localhost/api/auth/github', { method: 'POST' }) } as RequestEvent)
    expect(await postResponse.text()).toBe('Handled by core for POST')

    const optionsResponse = await OPTIONS({ request: new Request('http://localhost/api/auth/github', { method: 'OPTIONS' }) } as RequestEvent)
    expect(await optionsResponse.text()).toBe('Handled by core for OPTIONS')
  })

  describe('handle hook', () => {
    const { handle } = SvelteKitAuth(mockAuth)

    it('should add getSession to event.locals', async () => {
      const event = { request: new Request('http://localhost/'), locals: {} } as RequestEvent
      const resolve = vi.fn()
      await handle({ event, resolve })
      expect(event.locals).toHaveProperty('getSession')
      expect(typeof (event.locals as any).getSession).toBe('function')
    })

    it('getSession should return null if no session token is found', async () => {
      const event = {
        locals: {},
        request: new Request('http://localhost', { headers: new Headers() }),
      } as RequestEvent
      const resolve = vi.fn()
      await handle({ event, resolve })
      const session = await (event.locals as any).getSession()
      expect(session).toEqual({ user: null, session: null, accounts: null, providers: [], linkProviders: [] })
    })

    it('getSession should include configured providers in null-session fallback', async () => {
      const authInstance = {
        ...mockAuth,
        providerMap: new Map([['github', {}], ['google', {}]]),
      } as any
      const { handle: localHandle } = SvelteKitAuth(authInstance)

      const event = {
        locals: {},
        request: new Request('http://localhost', { headers: new Headers() }),
      } as RequestEvent
      const resolve = vi.fn()

      await localHandle({ event, resolve })

      await expect((event.locals as any).getSession()).resolves.toEqual({
        user: null,
        session: null,
        accounts: null,
        providers: ['github', 'google'],
        linkProviders: [],
      })
    })

    it('getSession should validate session from cookie', async () => {
      const event = {
        locals: {},
        request: new Request('http://localhost', {
          headers: { Cookie: `${SESSION_COOKIE_NAME}=test-token` },
        }),
      } as RequestEvent
      const resolve = vi.fn()
      mockAuth.validateSession.mockResolvedValueOnce({ user: { id: '1' }, session: { sub: '1' }, accounts: [] })

      await handle({ event, resolve })
      const session = await (event.locals as any).getSession()

      expect(mockAuth.validateSession).toHaveBeenCalledWith('test-token')
      expect(session).toEqual({ user: { id: '1' }, session: { sub: '1' }, accounts: [], providers: [], linkProviders: [] })
    })

    it('getSession should validate session from Authorization header', async () => {
      const event = {
        locals: {},
        request: new Request('http://localhost', {
          headers: { Authorization: 'Bearer test-token-header' },
        }),
      } as RequestEvent
      const resolve = vi.fn()
      mockAuth.validateSession.mockResolvedValueOnce({ user: { id: '2' }, session: { sub: '2' }, accounts: [] })

      await handle({ event, resolve })
      const session = await (event.locals as any).getSession()

      expect(mockAuth.validateSession).toHaveBeenCalledWith('test-token-header')
      expect(session).toEqual({ user: { id: '2' }, session: { sub: '2' }, accounts: [], providers: [], linkProviders: [] })
    })

    it('getSession should hide private claims while getServerSession keeps them', async () => {
      const event = {
        locals: {},
        request: new Request('http://localhost', {
          headers: { Authorization: 'Bearer token-with-claims' },
        }),
      } as RequestEvent
      const resolve = vi.fn()
      mockAuth.validateSession.mockResolvedValueOnce({
        user: { id: '3' },
        session: { privateClaim: 'secret', sub: '3', iat: 111, exp: 222 },
        accounts: [{ provider: 'github', providerAccountId: '123', accessToken: 'secret-token' }],
      })

      await handle({ event, resolve })

      const serverSession = await (event.locals as any).getServerSession()
      const clientSession = await (event.locals as any).getSession()

      expect(serverSession.session).toEqual({ privateClaim: 'secret', sub: '3', iat: 111, exp: 222 })
      expect(serverSession.accounts).toEqual([{ provider: 'github', providerAccountId: '123', accessToken: 'secret-token' }])
      expect(clientSession.session).toEqual({ sub: '3', iat: 111, exp: 222 })
      expect(clientSession.session).not.toHaveProperty('id')
      expect(clientSession.accounts).toEqual([{ provider: 'github', providerAccountId: '123', canUnlink: false }])
      expect(mockAuth.validateSession).toHaveBeenCalledTimes(1)
    })

    it('getSession should preserve configured providers while sanitizing the client session', async () => {
      const authInstance = {
        ...mockAuth,
        providerMap: new Map([['github', {}], ['google', {}]]),
        signJWT: vi.fn(),
        validateSession: vi.fn().mockResolvedValue({
          user: { id: '4' },
          session: { sub: '4', iat: 111, exp: 222 },
          accounts: [{ provider: 'github', providerAccountId: '123', accessToken: 'secret-token' }],
        }),
      } as any
      const { handle: localHandle } = SvelteKitAuth(authInstance)

      const event = {
        locals: {},
        request: new Request('http://localhost', {
          headers: { Authorization: 'Bearer token-with-providers' },
        }),
      } as RequestEvent
      const resolve = vi.fn()

      await localHandle({ event, resolve })

      const serverSession = await (event.locals as any).getServerSession()
      const clientSession = await (event.locals as any).getSession()

      expect(serverSession.session).toEqual({ sub: '4', iat: 111, exp: 222 })
      expect(serverSession.accounts).toEqual([{ provider: 'github', providerAccountId: '123', accessToken: 'secret-token' }])
      expect(clientSession.session).toEqual({ sub: '4', iat: 111, exp: 222 })
      expect(clientSession.session).not.toHaveProperty('id')
      expect(clientSession.accounts).toEqual([{ provider: 'github', providerAccountId: '123', canUnlink: false }])
      expect(clientSession.providers).toEqual(['github', 'google'])
      expect(authInstance.validateSession).toHaveBeenCalledTimes(1)
    })

    it('getSession should return a guest for a rejected token', async () => {
      const event = {
        locals: {},
        request: new Request('http://localhost', {
          headers: { Authorization: 'Bearer bad-token' },
        }),
      } as RequestEvent
      const resolve = vi.fn()
      mockAuth.validateSession.mockResolvedValueOnce(null)

      await handle({ event, resolve })
      const session = await (event.locals as any).getSession()

      expect(mockAuth.validateSession).toHaveBeenCalledWith('bad-token')
      expect(session).toEqual({ user: null, session: null, accounts: null, providers: [], linkProviders: [] })
    })

    it('should call resolve with the event', async () => {
      const event = { request: new Request('http://localhost/'), locals: {} } as RequestEvent
      const resolve = vi.fn(() => new Response('resolved'))
      const response = await handle({ event, resolve })
      expect(resolve).toHaveBeenCalledWith(event)
      expect(await response.text()).toBe('resolved')
    })

    it('getSession should memoize result within same request', async () => {
      const event = {
        locals: {},
        request: new Request('http://localhost', {
          headers: { Authorization: 'Bearer memoize-token' },
        }),
      } as RequestEvent
      const resolve = vi.fn()
      mockAuth.validateSession.mockResolvedValueOnce({ user: { id: 'memo' }, session: { sub: 'memo' }, accounts: [] })

      await handle({ event, resolve })

      // Call getSession multiple times
      const s1 = await (event.locals as any).getSession()
      const s2 = await (event.locals as any).getSession()
      const s3 = await (event.locals as any).getSession()

      expect(s1).toEqual({ user: { id: 'memo' }, session: { sub: 'memo' }, accounts: [], providers: [], linkProviders: [] })
      expect(s2).toEqual(s1)
      expect(s3).toEqual(s1)
      // Should only validate once despite 3 calls
      expect(mockAuth.validateSession).toHaveBeenCalledTimes(1)
    })

    it('getSession should have separate cache per request', async () => {
      mockAuth.validateSession
        .mockResolvedValueOnce({ user: { id: 'user-a' }, session: { sub: 'user-a' }, accounts: [] })
        .mockResolvedValueOnce({ user: { id: 'user-b' }, session: { sub: 'user-b' }, accounts: [] })

      // First request
      const event1 = {
        locals: {},
        request: new Request('http://localhost', {
          headers: { Authorization: 'Bearer token-a' },
        }),
      } as RequestEvent
      const resolve1 = vi.fn()
      await handle({ event: event1, resolve: resolve1 })
      const s1 = await (event1.locals as any).getSession()
      expect(s1.user?.id).toBe('user-a')

      // Second request (different event, different cache)
      const event2 = {
        locals: {},
        request: new Request('http://localhost', {
          headers: { Authorization: 'Bearer token-b' },
        }),
      } as RequestEvent
      const resolve2 = vi.fn()
      await handle({ event: event2, resolve: resolve2 })
      const s2 = await (event2.locals as any).getSession()
      expect(s2.user?.id).toBe('user-b')

      // Each request validated once
      expect(mockAuth.validateSession).toHaveBeenCalledTimes(2)
    })
  })
})

describe('SvelteKit session refresh', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('sets Set-Cookie when refreshed source is cookie', async () => {
    const authInstance = {
      ...mockAuth,
      refreshSession: vi.fn().mockResolvedValue({
        token: 'new-token',
        cookie: 'cookie-value',
        cookies: ['cookie-value'],
        cookieName: SESSION_COOKIE_NAME,
        maxAge: 123,
        source: 'cookie',
      }),
    } as any

    const { handle } = SvelteKitAuth(authInstance)
    const event = { request: new Request('http://localhost/'), locals: {} } as any
    const resolve = vi.fn(async () => new Response('ok'))

    const response = await handle({ event, resolve } as any)
    expect(response.headers.get('Set-Cookie')).toBe('cookie-value')
    expect(response.headers.get(REFRESHED_TOKEN_HEADER)).toBeNull()
  })

  it('sets X-Refreshed-Token when refreshed source is bearer', async () => {
    const authInstance = {
      ...mockAuth,
      refreshSession: vi.fn().mockResolvedValue({
        token: 'new-token',
        cookie: 'cookie-value',
        cookieName: SESSION_COOKIE_NAME,
        maxAge: 123,
        source: 'bearer',
      }),
    } as any

    const { handle } = SvelteKitAuth(authInstance)
    const event = { request: new Request('http://localhost/'), locals: {} } as any
    const resolve = vi.fn(async () => new Response('ok'))

    const response = await handle({ event, resolve } as any)
    expect(response.headers.get(REFRESHED_TOKEN_HEADER)).toBe('new-token')
    expect(response.headers.get('Set-Cookie')).toBeNull()
  })
})

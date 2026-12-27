import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { REFRESHED_TOKEN_HEADER } from '../../src'
import { SESSION_COOKIE_NAME } from '../../src/core/cookies'
import { SolidAuth } from '../../src/solid'

const mocks = vi.hoisted(() => ({
  createHandler: vi.fn(),
  event: undefined as any,
}))

vi.mock('@solidjs/web', () => ({
  getRequestEvent: () => mocks.event,
}))

vi.mock('../../src/core/handler', () => ({ createHandler: mocks.createHandler }))

function createMockAuth(overrides: Record<string, unknown> = {}) {
  return {
    providerMap: new Map([['github', {}]]),
    plugins: [],
    signJWT: vi.fn(),
    validateSession: vi.fn(),
    refreshSession: vi.fn().mockResolvedValue(null),
    basePath: '/api/auth',
    cookieOptions: {},
    session: { ttl: 604800, strategy: 'auto', refresh: { threshold: 0.5 } },
    development: false,
    ...overrides,
  } as any
}

describe('Solid 2 server integration', () => {
  beforeEach(() => {
    mocks.event = undefined
    mocks.createHandler.mockReset()
    mocks.createHandler.mockReturnValue((request: Request) => new Response(request.method))
  })

  it('creates API handlers for the given auth instance', async () => {
    const auth = createMockAuth({ development: true, errorRedirect: undefined })
    const handlers = SolidAuth(auth)

    expect(auth.development).toBe(true)
    expect(auth.errorRedirect).toBeUndefined()
    expect(mocks.createHandler.mock.calls[0][0]).toBe(auth)
    expect(await (await handlers.POST({
      request: new Request('https://app.test/api/auth/signout', { method: 'POST' }),
    })).text()).toBe('POST')
  })

  it('attaches memoized safe and sensitive sessions and calls next', async () => {
    const validateSession = vi.fn().mockResolvedValue({
      user: { id: 'user-1' },
      session: { privateClaim: 'secret', sub: 'user-1', exp: 123 },
      accounts: [{
        provider: 'github',
        providerAccountId: 'account-1',
        accessToken: 'secret-access-token',
      }],
    })
    const auth = createMockAuth({ validateSession })
    const request = new Request('https://app.test/private', {
      headers: { Authorization: 'Bearer session-token' },
    })
    mocks.event = { request, locals: {}, response: { headers: new Headers() } }
    const nextResponse = new Response('next response', { status: 202 })
    const next = vi.fn().mockResolvedValue(nextResponse)

    const response = await SolidAuth(auth).middleware(request, next)
    const serverOne = await mocks.event.locals.getServerSession()
    const serverTwo = await mocks.event.locals.getServerSession()
    const clientOne = await mocks.event.locals.getSession()
    const clientTwo = await mocks.event.locals.getSession()

    expect(response).toBe(nextResponse)
    expect(next).toHaveBeenCalledOnce()
    expect(serverTwo).toBe(serverOne)
    expect(clientTwo).toBe(clientOne)
    expect(validateSession).toHaveBeenCalledOnce()
    expect(serverOne.session.privateClaim).toBe('secret')
    expect(serverOne.accounts[0].accessToken).toBe('secret-access-token')
    expect(clientOne.session).toEqual({ sub: 'user-1', exp: 123 })
    expect(clientOne.accounts).toEqual([{ provider: 'github', providerAccountId: 'account-1', canUnlink: false }])
    expect(clientOne.providers).toEqual(['github'])
  })

  it('accepts the Solid start-mode request event without relying on ambient event lookup', async () => {
    const request = new Request('https://app.test/_server/data/read', { headers: { Authorization: 'Bearer token' } })
    const event = { request, locals: {}, response: { headers: new Headers() } } as any
    const auth = createMockAuth({ session: { ttl: 604800, strategy: 'auto', refresh: false }, validateSession: vi.fn().mockResolvedValue(null) })
    await SolidAuth(auth).middleware(event, () => new Response())
    expect(await event.locals.getServerSession()).toBeNull()
    expect(await event.locals.getSession()).toMatchObject({ user: null, session: null })
  })

  it('writes refresh headers to a provided event while preserving its request body', async () => {
    const request = new Request('https://app.test/_server/data/write', { method: 'POST', body: 'original body' })
    const event = { request, locals: {}, response: { headers: new Headers() } } as any
    const auth = createMockAuth({ refreshSession: vi.fn().mockResolvedValue({ source: 'bearer', token: 'new-token' }) })
    await SolidAuth(auth).middleware(event, async () => {
      expect(await event.request.text()).toBe('original body')
      return new Response()
    })
    expect(event.response.headers.get(REFRESHED_TOKEN_HEADER)).toBe('new-token')
  })

  it('appends refreshed cookies to the response stub without replacing existing cookies', async () => {
    const auth = createMockAuth({
      refreshSession: vi.fn().mockResolvedValue({
        source: 'cookie',
        token: 'new-token',
        cookie: `${SESSION_COOKIE_NAME}=new-token; Path=/; HttpOnly`,
        cookies: [`${SESSION_COOKIE_NAME}=new-token; Path=/; HttpOnly`],
      }),
    })
    const stubHeaders = new Headers()
    stubHeaders.append('Set-Cookie', 'app-cookie=one; Path=/')
    mocks.event = {
      request: new Request('https://app.test/dashboard'),
      locals: {},
      response: { headers: stubHeaders },
    }
    const downstream = new Response('downstream', {
      headers: { 'X-Downstream': 'preserved' },
    })
    const next = vi.fn().mockResolvedValue(downstream)

    const response = await SolidAuth(auth).middleware(mocks.event.request, next)

    expect(response).not.toBe(downstream)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(downstream.headers.has('Cache-Control')).toBe(false)
    expect(response.headers.get('X-Downstream')).toBe('preserved')
    expect(next).toHaveBeenCalledOnce()
    expect(stubHeaders.getSetCookie()).toEqual([
      'app-cookie=one; Path=/',
      `${SESSION_COOKIE_NAME}=new-token; Path=/; HttpOnly`,
    ])
  })

  it('sets bearer refresh headers while preserving the downstream response', async () => {
    const auth = createMockAuth({
      refreshSession: vi.fn().mockResolvedValue({
        source: 'bearer',
        token: 'new-bearer-token',
        cookie: 'unused',
      }),
    })
    const request = new Request('https://app.test/dashboard')
    mocks.event = { request, locals: {} }
    const downstream = new Response('ok', { headers: { 'X-App': 'kept' } })

    const response = await SolidAuth(auth).middleware(request, () => downstream)

    expect(response.headers.get(REFRESHED_TOKEN_HEADER)).toBe('new-bearer-token')
    expect(response.headers.get('X-App')).toBe('kept')
    expect(await response.text()).toBe('ok')
  })

  it('skips refresh on the Gau auth base path and still calls next', async () => {
    const refreshSession = vi.fn()
    const auth = createMockAuth({ refreshSession })
    const request = new Request('https://app.test/api/auth/callback/github')
    mocks.event = { request, locals: {} }
    const downstream = new Response('auth response', {
      headers: { 'Set-Cookie': 'gau-session=callback; Path=/' },
    })
    const next = vi.fn().mockResolvedValue(downstream)

    const response = await SolidAuth(auth).middleware(request, next)

    expect(response).toBe(downstream)
    expect(next).toHaveBeenCalledOnce()
    expect(refreshSession).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie()).toEqual(['gau-session=callback; Path=/'])
  })
})

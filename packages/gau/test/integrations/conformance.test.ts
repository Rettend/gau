import { clearedOAuthCookie, OAUTH_COOKIE_PREFIX } from '../handler'
import type { RequestEvent as SolidRequestEvent } from '@solidjs/web'
import type { RequestEvent as SvelteKitRequestEvent } from '@sveltejs/kit'
import type { APIContext } from 'astro'
import type { Auth, GauWebLocals, RefreshSessionOptions } from '../../src'
import { handleServerFunctionRequest, registerServerFunction } from '@solidjs/web/server-functions/server'
import { createContext } from 'astro/middleware'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { cookieName, createAuth, ErrorCodes, REFRESHED_TOKEN_HEADER } from '../../src'
import { SESSION_COOKIE_NAME } from '../../src/core/cookies'
import { MemoryAdapter } from '../../src/adapters/memory'
import { AstroAuth } from '../../src/astro'
import { MarkoRunAuth } from '../../src/marko-run'
import { SolidAuth } from '../../src/solid'
import { SvelteKitAuth } from '../../src/sveltekit'
import { linkAccount } from '../adapters/accounts'

type Result = Response | Promise<Response>

const sharedCacheHeaders = {
  'Cache-Control': 'public, max-age=60, s-maxage=120',
  'CDN-Cache-Control': 'public, max-age=120',
  'Surrogate-Control': 'max-age=120',
}

function expectPrivateCache(headers: Headers) {
  expect(headers.get('Cache-Control')).toBe('private, no-store')
  expect(headers.has('CDN-Cache-Control')).toBe(false)
  expect(headers.has('Surrogate-Control')).toBe(false)
}

type Downstream = (locals: GauWebLocals) => Result
type RunMiddleware = (request: Request, next: Downstream) => Result
type Factory = (auth: Auth<[]>) => {
  run: RunMiddleware
  get: (request: Request) => Result
  post: (request: Request) => Result
}

function context<T extends { request: Request } = { request: Request }>(request: Request) {
  return { request, locals: {} } as T & { locals: GauWebLocals }
}

const integrations = {
  SvelteKit(auth) {
    const gau = SvelteKitAuth(auth)
    return {
      run: (request, next) => {
        const event = context<SvelteKitRequestEvent>(request)
        return gau.handle({
          event,
          resolve: () => next(event.locals),
        })
      },
      get: request => gau.GET(context<SvelteKitRequestEvent>(request)),
      post: request => gau.POST(context<SvelteKitRequestEvent>(request)),
    }
  },
  Solid(auth) {
    const gau = SolidAuth(auth)
    return {
      run: (request, next) => {
        const event = context<SolidRequestEvent>(request)
        return gau.middleware(event, () => next(event.locals))
      },
      get: request => gau.GET(context(request)),
      post: request => gau.POST(context(request)),
    }
  },
  Astro(auth) {
    const gau = AstroAuth(auth)
    return {
      run: (request, next) => {
        const ctx = createContext({ request, defaultLocale: '' })
        return gau.onRequest(ctx, async () => next(ctx.locals as GauWebLocals))
      },
      get: request => gau.GET(context<APIContext>(request)),
      post: request => gau.POST(context<APIContext>(request)),
    }
  },
  'Marko Run'(auth) {
    const gau = MarkoRunAuth(auth)
    return {
      run: (request, next) => {
        const ctx = { request }
        return gau.middleware(ctx, () => next(ctx as typeof ctx & GauWebLocals))
      },
      get: request => gau.GET({ request }),
      post: request => gau.POST({ request }),
    }
  },
} satisfies Record<string, Factory>

function createTestAuth(errorRedirect?: string, development = false, refresh?: false | RefreshSessionOptions) {
  return createAuth({
    adapter: MemoryAdapter(),
    providers: [],
    basePath: '/custom/auth',
    baseURL: 'https://app.test/deploy',
    development,
    errorRedirect,
    jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' },
    session: { refresh },
    trustedOrigins: ['https://app.test'],
  })
}

function authRequest(path: string, token: string, method = 'GET', sessionName: string = SESSION_COOKIE_NAME) {
  return new Request(`https://app.test${path}`, {
    method,
    headers: { Cookie: `${sessionName}=${token}`, Origin: 'https://app.test' },
  })
}

describe.each(Object.entries<Factory>(integrations))('%s integration', (_name, factory) => {
  afterEach(() => vi.useRealTimers())

  it('attaches lazy, memoized client and server session helpers and can disable refresh', async () => {
    const auth = createTestAuth(undefined, false, false)
    const user = await auth.adapter.createUser({})
    await linkAccount(auth.adapter, {
      userId: user.id, provider: 'github', providerAccountId: '1', accessToken: 'secret-access-token',
    })
    const token = (await auth.issueSession(user.id)).token
    const validate = vi.spyOn(auth, 'validateSession')
    const refresh = vi.spyOn(auth, 'refreshSession')
    const gau = factory(auth)

    const response = await gau.run(authRequest('/account', token), async (locals) => {
      expect(validate).not.toHaveBeenCalled()

      const [client, server] = await Promise.all([locals.getSession(), locals.getServerSession()])
      expect(client.user?.id).toBe(user.id)
      expect(client.session).not.toHaveProperty('id')
      expect(client.accounts).toEqual([{ provider: 'github', providerAccountId: '1', canUnlink: false }])
      expect(server?.session).not.toHaveProperty('id')
      expect(JSON.stringify(server)).not.toContain(token)
      expect(server?.accounts[0]?.accessToken).toBe('secret-access-token')
      expect(await locals.getSession()).toBe(client)
      expect(await locals.getServerSession()).toBe(server)
      return new Response('account')
    })

    expect(await response.text()).toBe('account')
    expect(validate).toHaveBeenCalledOnce()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('gives signed-out requests a null server session and a client session', async () => {
    const gau = factory(createTestAuth())
    await gau.run(new Request('https://app.test/account'), async (locals) => {
      expect(await locals.getServerSession()).toBeNull()
      expect(await locals.getSession()).toMatchObject({ user: null, accounts: null, providers: [] })
      return new Response()
    })
  })

  it.each([
    ['the default', undefined, 60_000, true],
    ['a later threshold', { threshold: 0.9 }, 60_000, false],
    ['a later threshold once reached', { threshold: 0.9 }, 95_000, true],
    ['false', false, 95_000, false],
  ] as const)('applies session.refresh with %s to the middleware and GET /session', async (_name, refresh, elapsed, refreshes) => {
    vi.useFakeTimers()
    const auth = createTestAuth(undefined, false, refresh)
    const token = (await auth.issueSession((await auth.adapter.createUser({})).id, { ttl: 100 })).token
    vi.advanceTimersByTime(elapsed)
    const gau = factory(auth)
    const page = await gau.run(authRequest('/account', token), () => new Response('page'))
    const session = await gau.get(authRequest('/deploy/custom/auth/session', token))
    expect(session.status).toBe(200)
    for (const response of [page, session])
      expect(response.headers.getSetCookie().some(cookie => cookie.startsWith(`${SESSION_COOKIE_NAME}=`))).toBe(refreshes)
  })

  it('skips both auth mounts without skipping similarly named application routes', async () => {
    const auth = createTestAuth(undefined, false, { threshold: 0 })
    const user = await auth.adapter.createUser({})
    const token = (await auth.issueSession(user.id)).token
    const refresh = vi.spyOn(auth, 'refreshSession')
    const gau = factory(auth)

    for (const path of ['/custom/auth', '/custom/auth/callback/github', '/deploy/custom/auth/session']) {
      const response = new Response('auth route')
      expect(await gau.run(authRequest(path, token), () => response)).toBe(response)
    }
    expect(refresh).not.toHaveBeenCalled()

    const response = await gau.run(authRequest('/custom/author', token), () => new Response('app route'))
    expect(refresh).toHaveBeenCalledOnce()
    expect(response.headers.getSetCookie()[0]).toMatch(new RegExp(`^${SESSION_COOKIE_NAME}=`))
  })

  it('keeps sign-out clearing cookies when the incoming token is due for refresh', async () => {
    vi.useFakeTimers()
    const auth = createTestAuth()
    const user = await auth.adapter.createUser({})
    const token = (await auth.issueSession(user.id, { data: {}, ttl: 100 })).token
    const request = authRequest('/deploy/custom/auth/signout', token, 'POST')
    request.headers.append('Cookie', `${OAUTH_COOKIE_PREFIX}${'a'.repeat(16)}=pending`)
    vi.advanceTimersByTime(51_000)
    expect(await auth.refreshSession(request, { threshold: 0.5 })).not.toBeNull()
    const refresh = vi.spyOn(auth, 'refreshSession')
    const gau = factory(auth)

    const response = await gau.run(request, () => gau.post(request))
    expect(response.status).toBe(200)
    const cookies = response.headers.getSetCookie()
    expect(cookies).toEqual([
      expect.stringContaining(`${SESSION_COOKIE_NAME}=; Max-Age=0`),
      expect.stringContaining(`${cookieName(auth, 'session-epoch')}=`),
      expect.stringContaining(`${cookieName(auth, 'session-backup')}=; Max-Age=0`),
      clearedOAuthCookie,
    ])
    expect(response.headers.has(REFRESHED_TOKEN_HEADER)).toBe(false)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('appends a refreshed cookie to the cookies set by the application', async () => {
    const auth = createTestAuth(undefined, false, { threshold: 0 })
    const user = await auth.adapter.createUser({})
    const token = (await auth.issueSession(user.id)).token
    const gau = factory(auth)
    const headers = new Headers()
    headers.append('Set-Cookie', 'theme=dark; Path=/')
    headers.append('Set-Cookie', `${SESSION_COOKIE_NAME}-other=untouched; Path=/`)
    headers.append('Set-Cookie', 'legacy=; Expires=Thu, 01 Jan 1970 00:00:00 GMT')

    const response = await gau.run(authRequest('/account', token), () => new Response('page', { headers, status: 202 }))
    expect(response.status).toBe(202)
    expect(await response.text()).toBe('page')
    expect(response.headers.getSetCookie()).toEqual([
      ...headers.getSetCookie(),
      expect.stringMatching(new RegExp(`^${SESSION_COOKIE_NAME}=`)),
    ])
  })

  it.each(['replaces', 'clears'])('keeps the route cookie when a non-auth route %s a session', async (action) => {
    const auth = createTestAuth(undefined, false, { threshold: 0 })
    const original = await auth.issueSession((await auth.adapter.createUser({})).id)
    const replacement = await auth.issueSession((await auth.adapter.createUser({})).id)
    const cookie = action === 'replaces' ? replacement.cookie : `${SESSION_COOKIE_NAME}=; Max-Age=0; Path=/`
    const request = authRequest('/account/session', original.token, 'POST')
    const refresh = vi.spyOn(auth, 'refreshSession')
    const gau = factory(auth)

    const response = await gau.run(request, () => new Response(null, { headers: { 'Set-Cookie': cookie } }))
    expect(await refresh.mock.results[0]?.value).toMatchObject({ source: 'cookie' })
    expect(response.headers.getSetCookie()).toEqual([cookie])
  })

  it.each(['cookie', 'bearer'] as const)('makes responses with a refreshed %s private', async (source) => {
    const auth = createTestAuth(undefined, false, { threshold: 0 })
    const token = (await auth.issueSession((await auth.adapter.createUser({})).id)).token
    const request = source === 'cookie' ? authRequest('/account', token) : new Request('https://app.test/account', {
      headers: { Authorization: `Bearer ${token}` },
    })
    const gau = factory(auth)
    const response = await gau.run(request, () => new Response('page', { headers: sharedCacheHeaders }))
    if (source === 'cookie') expect(response.headers.getSetCookie()[0]).toMatch(new RegExp(`^${SESSION_COOKIE_NAME}=`))
    else expect(response.headers.has(REFRESHED_TOKEN_HEADER)).toBe(true)
    expectPrivateCache(response.headers)
  })

  it('keeps the new bearer token issued by a non-auth route', async () => {
    const auth = createTestAuth(undefined, false, { threshold: 0 })
    const token = (await auth.issueSession((await auth.adapter.createUser({})).id)).token
    const replacement = (await auth.issueSession((await auth.adapter.createUser({})).id)).token
    const request = new Request('https://app.test/account/session', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    })
    const refresh = vi.spyOn(auth, 'refreshSession')
    const gau = factory(auth)

    const response = await gau.run(request, () => new Response(null, { headers: { [REFRESHED_TOKEN_HEADER]: replacement } }))
    expect(await refresh.mock.results[0]?.value).toMatchObject({ source: 'bearer' })
    expect(response.headers.get(REFRESHED_TOKEN_HEADER)).toBe(replacement)
  })

  it.each([true, false])('uses the auth instance cookies with development: %s', async (development) => {
    const auth = Object.freeze(createTestAuth(undefined, development, { threshold: 0 }))
    const user = await auth.adapter.createUser({})
    const issued = await auth.issueSession(user.id)
    const token = issued.token
    const gau = factory(auth)
    const secure = !development
    const name = secure ? SESSION_COOKIE_NAME : '__gau-session-token'
    expect(issued.cookieName).toBe(name)
    const run = await gau.run(authRequest('/account', token, 'GET', name), async locals => Response.json(await locals.getSession()))
    expect((await run.json()).user).toMatchObject({ id: user.id })

    const signout = await gau.post(authRequest('/custom/auth/signout', token, 'POST', name))
    expect(signout.status).toBe(200)
    const refreshed = await gau.run(authRequest('/account', token, 'GET', name), () => new Response())
    for (const response of [signout, refreshed]) {
      const sessionCookie = response.headers.getSetCookie().find(cookie => cookie.startsWith(`${name}=`))
      expect(sessionCookie).toContain('HttpOnly')
      expect(sessionCookie).toContain('SameSite=Lax')
      expect(sessionCookie?.includes('; Secure')).toBe(secure)
    }
    expect(issued.cookie.includes('; Secure')).toBe(secure)
  })

  it('renders the built-in browser error page unless an error redirect is configured', async () => {
    const auth = Object.freeze(createTestAuth())
    const request = new Request('https://app.test/deploy/custom/auth/not-configured')

    const fallback = await factory(auth).get(request)
    expect(fallback.status).toBe(400)
    expect(fallback.headers.get('Location')).toBeNull()
    expect(fallback.headers.get('Content-Type')).toContain('text/html')
    expect(await fallback.text()).toContain('PROVIDER_NOT_FOUND')

    const configured = await factory(Object.freeze(createTestAuth('/login/error'))).get(request)
    const location = new URL(configured.headers.get('Location')!, request.url)
    expect(configured.status).toBe(302)
    expect(location.pathname).toBe('/login/error')
    expect(location.searchParams.get('code')).toBe(ErrorCodes.PROVIDER_NOT_FOUND)
  })
})

it.each(['sets', 'deletes'])('does not refresh when an Astro route %s the session via ctx.cookies', async (action) => {
  const auth = createTestAuth(undefined, false, { threshold: 0 })
  const token = (await auth.issueSession((await auth.adapter.createUser({})).id)).token
  const replacement = (await auth.issueSession((await auth.adapter.createUser({})).id)).token
  const request = authRequest('/account/session', token, 'POST')
  const ctx = createContext({ request, defaultLocale: '' })
  const refresh = vi.spyOn(auth, 'refreshSession')
  const gau = AstroAuth(auth)

  const response = await gau.onRequest(ctx, async () => {
    if (action === 'sets') ctx.cookies.set(SESSION_COOKIE_NAME, replacement, { path: '/' })
    else ctx.cookies.delete(SESSION_COOKIE_NAME, { path: '/' })
    return new Response()
  })
  expect(await refresh.mock.results[0]?.value).toMatchObject({ source: 'cookie' })
  expect(response.headers.getSetCookie()).toEqual([])
  const pending = [...ctx.cookies.headers()]
  expect(pending).toHaveLength(1)
  expect(pending[0]).toContain(`${SESSION_COOKIE_NAME}=${action === 'sets' ? replacement : 'deleted'};`)
  if (action === 'deletes') expect(pending[0]).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT')
})

it.each([
  ['replacement cookie', 'cookie', 'Set-Cookie', `${SESSION_COOKIE_NAME}=new-session; Path=/`],
  ['clearing cookie', 'cookie', 'Set-Cookie', `${SESSION_COOKIE_NAME}=; Max-Age=0; Path=/`],
  ['replacement token', 'bearer', REFRESHED_TOKEN_HEADER, 'new-session'],
] as const)('keeps the %s set via the Solid response stub', async (_action, source, name, value) => {
  const auth = createTestAuth(undefined, false, { threshold: 0 })
  const token = (await auth.issueSession((await auth.adapter.createUser({})).id)).token
  const request = source === 'cookie' ? authRequest('/account/session', token) : new Request('https://app.test/account/session', {
    headers: { Authorization: `Bearer ${token}` },
  })
  const refresh = vi.spyOn(auth, 'refreshSession')
  const gau = SolidAuth(auth)
  const stub = { headers: new Headers(), committed: false }
  const event = { ...context<SolidRequestEvent>(request), response: stub }

  const response = await gau.middleware(event, () => {
    stub.headers.set(name, value)
    // A server function or render can commit the head before middleware resumes.
    stub.committed = true
    return new Response()
  })
  expect(await refresh.mock.results[0]?.value).toMatchObject({ source })
  expect(response.headers.has(name)).toBe(false)
  if (source === 'cookie') expect(stub.headers.getSetCookie()).toEqual([value])
  else expect(stub.headers.get(name)).toBe(value)
})

it.each(['cookie', 'bearer'] as const)('makes Solid responses private when refreshing a %s on the response stub', async (source) => {
  const auth = createTestAuth(undefined, false, { threshold: 0 })
  const token = (await auth.issueSession((await auth.adapter.createUser({})).id)).token
  const request = source === 'cookie' ? authRequest('/account', token) : new Request('https://app.test/account', {
    headers: { Authorization: `Bearer ${token}` },
  })
  const gau = SolidAuth(auth)
  const stub = { headers: new Headers(sharedCacheHeaders), committed: false }
  const event = { ...context<SolidRequestEvent>(request), response: stub }

  const response = await gau.middleware(event, () => new Response('page', { headers: sharedCacheHeaders }))
  expect(stub.headers.has(source === 'cookie' ? 'Set-Cookie' : REFRESHED_TOKEN_HEADER)).toBe(true)
  expectPrivateCache(stub.headers)
  expectPrivateCache(response.headers)
})

it('lets a cross-origin token client read a refresh on a Solid server-function response', async () => {
  const auth = createTestAuth(undefined, false, { threshold: 0 })
  const user = await auth.adapter.createUser({})
  const token = (await auth.issueSession(user.id)).token
  registerServerFunction('gau-conformance', async () => 'server-function data')
  const request = new Request('https://api.test/_server/data/gau-conformance', {
    method: 'POST',
    headers: { 'Origin': 'https://app.test', 'Sec-Fetch-Site': 'cross-site', 'Authorization': `Bearer ${token}` },
  })
  const event = { ...context<SolidRequestEvent>(request), response: { headers: new Headers() } }

  const response = await SolidAuth(auth).middleware(event, () => handleServerFunctionRequest(request, {
    csrf: { origin: ['https://app.test'], allowCredentials: true },
    createEvent: () => event,
    provideEvent: (_event, run) => run(),
  }))

  expect(response.status).toBe(200)
  expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://app.test')
  const exposed = response.headers.get('Access-Control-Expose-Headers')!.split(', ')
  expect(exposed).toContain(REFRESHED_TOKEN_HEADER)
  expect(exposed.length).toBeGreaterThan(1)
  expect(await auth.validateSession(response.headers.get(REFRESHED_TOKEN_HEADER)!)).toMatchObject({ user: { id: user.id } })
  expect(await response.text()).toContain('server-function data')
})

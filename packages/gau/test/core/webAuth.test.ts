import { createContext } from 'astro/middleware'
import { describe, expect, it, vi } from 'vite-plus/test'
import { MarkoRunAuth } from '../../src/marko-run'
import { AstroAuth } from '../../src/astro'
import { MemoryAdapter } from '../../src/adapters/memory'
import { createAuth, createWebAuth, REFRESHED_TOKEN_HEADER } from '../../src'
import { SESSION_COOKIE_NAME } from '../../src/core/cookies'
import { setup, clearedOAuthCookie, OAUTH_COOKIE_PREFIX } from '../handler'

describe('web integrations', () => {
  it.each([createWebAuth, MarkoRunAuth, AstroAuth])(
    'isolates requests and only exposes safe page data',
    async (factory) => {
      const { auth } = setup()
      const validate = vi.spyOn(auth, 'validateSession').mockResolvedValue({
        user: { id: 'alice', sessionVersion: 0 },
        session: { privateClaim: 'secret', sub: 'alice' },
        accounts: [{ userId: 'alice', provider: 'github', providerAccountId: '1', accessToken: 'private' }],
      })
      const web = factory(auth)
      const request = new Request('https://app.test/', { headers: { Authorization: 'Bearer token' } })
      const [safe, server] = await Promise.all([web.getSession(request), web.getServerSession(request)])
      expect(validate).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(safe)).not.toContain('secret')
      expect(JSON.stringify(safe)).not.toContain('private')
      expect(server?.accounts[0]?.accessToken).toBe('private')
      expect((await web.getSession(new Request('https://app.test/'))).user).toBeNull()
      expect(await web.getSession(request)).toBe(safe)
    },
  )

  it('preserves streamed bodies and other cookies when refreshing', async () => {
    const { auth } = setup()
    vi.spyOn(auth, 'refreshSession').mockResolvedValue({
      source: 'cookie',
      token: 'new',
      cookie: 'gau.session=new; Path=/',
      cookies: ['gau.session=new; Path=/'],
    } as any)
    const web = createWebAuth(auth)
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('page'))
        controller.close()
      },
    })
    const response = await web.refresh(
      new Request('https://app.test/account'),
      () =>
        new Response(stream, {
          status: 202,
          headers: { 'Set-Cookie': 'theme=dark; Path=/' },
        }),
    )
    expect(response.status).toBe(202)
    expect(response.headers.getSetCookie()).toHaveLength(2)
    expect(await response.text()).toBe('page')
  })

  it.each(['cookie', 'bearer'])('keeps %s refreshes off shared responses', async (source) => {
    const auth = createAuth({ adapter: MemoryAdapter(), providers: [], jwt: { secret: 'a'.repeat(32) }, session: { refresh: { threshold: 0 } } })
    const web = createWebAuth(auth)
    const { token, cookieName } = await auth.issueSession((await auth.adapter.createUser({})).id)
    const url = 'https://app.test/page'
    const headers = new Headers()
    if (source === 'cookie') headers.set('Cookie', `${cookieName}=${token}`)
    else headers.set('Authorization', `Bearer ${token}`)
    const shared = new Response(null, { status: 204 })
    const first = await web.refresh(new Request(url, { headers }), () => shared)
    const second = await web.refresh(new Request(url), () => shared)
    expect(first.headers.has(source === 'cookie' ? 'set-cookie' : REFRESHED_TOKEN_HEADER)).toBe(true)
    expect(second.headers.has('set-cookie')).toBe(false)
    expect(second.headers.has(REFRESHED_TOKEN_HEADER)).toBe(false)
  })

  it('does not restore a signed-out browser when an earlier cookie refresh arrives late', async () => {
    const auth = createAuth({ adapter: MemoryAdapter(), providers: [], jwt: { secret: 'a'.repeat(32) }, session: { refresh: { threshold: 0 } } })
    const web = createWebAuth(auth)
    const user = await auth.adapter.createUser({})
    const origin = 'https://app.test'
    const { cookie, cookieName } = await auth.issueSession(user.id)
    const headers = { Cookie: cookie.split(';')[0]!, Origin: origin }
    const page = await web.refresh(new Request(origin, { headers }), () => new Response(null))
    const signout = await web.handle(new Request(`${origin}/api/auth/signout`, { method: 'POST', headers }))
    const marker = signout.headers
      .getSetCookie()
      .find((value) => value.startsWith('__Host-gau-session-epoch='))!
      .split(';')[0]
    const read = (value: string) =>
      web.getSession(new Request(origin, { headers: { Cookie: `${marker}; ${value.split(';')[0]}` } }))
    const refreshed = page.headers.getSetCookie().find((value) => value.startsWith(`${cookieName}=`))!
    expect((await read(refreshed)).user).toBeNull()
    const fresh = await auth.issueSession(user.id)
    expect((await read(fresh.cookie)).user?.id).toBe(user.id)
    const next = await web.refresh(new Request(origin, { headers: { Cookie: `${marker}; ${fresh.cookie.split(';')[0]}` } }), () => new Response(null))
    expect((await read(next.headers.getSetCookie()[0]!)).user?.id).toBe(user.id)
  })

  it('can refresh a response with immutable headers', async () => {
    const { auth } = setup()
    vi.spyOn(auth, 'refreshSession').mockResolvedValue({
      source: 'cookie',
      token: 'new',
      cookie: 'gau.session=new; Path=/',
      cookies: ['gau.session=new; Path=/'],
    } as any)
    const web = createWebAuth(auth)
    const redirect = Response.redirect('https://app.test/next', 303)
    const response = await web.refresh(new Request('https://app.test/account'), () => redirect)
    expect(response.status).toBe(303)
    expect(response.headers.get('Location')).toBe('https://app.test/next')
    expect(response.headers.getSetCookie()).toEqual(['gau.session=new; Path=/'])
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('does not refresh over sign-out or callback responses', async () => {
    const { auth } = setup()
    const refresh = vi.spyOn(auth, 'refreshSession')
    const web = createWebAuth(auth)
    for (const action of ['signout', 'callback/github']) {
      const response = new Response(null, { headers: { 'Set-Cookie': 'gau.session=; Max-Age=0' } })
      expect(await web.refresh(new Request(`https://app.test/api/auth/${action}`), () => response)).toBe(response)
    }
    expect(refresh).not.toHaveBeenCalled()
  })

  it.each([
    ['no list', undefined, 'X-Refreshed-Token'],
    ['the app’s list', 'X-Trace', 'X-Trace, X-Refreshed-Token'],
    ['a wildcard', '*', '*, X-Refreshed-Token'],
    ['a list that already names it', 'x-refreshed-token, X-Trace', 'x-refreshed-token, X-Trace'],
  ])('exposes a refreshed token to cross-origin scripts on a response with %s', async (_name, exposed, expected) => {
    const { auth } = setup()
    vi.spyOn(auth, 'refreshSession').mockResolvedValue({ source: 'bearer', token: 'new' } as any)
    const web = createWebAuth(auth)
    const headers: Record<string, string> = exposed ? { 'Access-Control-Expose-Headers': exposed } : {}
    const request = new Request('https://app.test/account')

    const direct = await web.refresh(request, () => new Response('page', { headers }))
    expect(direct.headers.get('Access-Control-Expose-Headers')).toBe(expected)

    // A framework fills the returned Response's missing headers from the stub.
    const stub = new Headers(headers)
    const merged = await web.refresh(request, () => new Response('page', { headers }), () => ({ responseStub: { headers: stub } }))
    expect(stub.get('Access-Control-Expose-Headers')).toBe(expected)
    expect(merged.headers.get('Access-Control-Expose-Headers')).toBe(exposed ? expected : null)
  })

  it('attaches lazy helpers to Astro locals', async () => {
    const { auth } = setup()
    const gau = AstroAuth(auth)
    const ctx = { request: new Request('https://app.test/'), locals: {} } as any
    const response = new Response('page')
    expect(await gau.onRequest(ctx, async () => response)).toBe(response)
    expect((await ctx.locals.getSession()).user).toBeNull()
  })

  it('refreshes only after half the token lifetime by default in web and Astro middleware', async () => {
    vi.useFakeTimers()
    try {
      const { auth } = setup()
      const user = await auth.adapter.createUser({})
      const token = (await auth.issueSession(user.id, { data: {}, ttl: 100 })).token
      const request = new Request('https://app.test/account', { headers: { Authorization: `Bearer ${token}` } })
      const web = createWebAuth(auth)
      const astro = AstroAuth(auth)
      const next = async () => new Response('page')
      const ctx = createContext({ request, defaultLocale: '' })
      const astroRefresh = () => astro.onRequest(ctx, next)
      vi.advanceTimersByTime(49_000)
      expect((await web.refresh(request, next)).headers.has(REFRESHED_TOKEN_HEADER)).toBe(false)
      expect((await astroRefresh()).headers.has(REFRESHED_TOKEN_HEADER)).toBe(false)
      vi.advanceTimersByTime(1000)
      expect((await web.refresh(request, next)).headers.has(REFRESHED_TOKEN_HEADER)).toBe(true)
      expect((await astroRefresh()).headers.has(REFRESHED_TOKEN_HEADER)).toBe(true)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('supports form sign-out while retaining origin checks and cookie deletion', async () => {
    const { auth } = setup()
    const web = createWebAuth(auth)
    const request = (target: string, origin = 'http://localhost') =>
      new Request(`http://localhost/api/auth/signout?redirectTo=${encodeURIComponent(target)}`, {
        method: 'POST',
        headers: { Origin: origin, Cookie: `${OAUTH_COOKIE_PREFIX}${'a'.repeat(16)}=pending` },
      })
    const response = await web.handle(request('/signed-out'))
    expect(response.status).toBe(303)
    expect(response.headers.get('Location')).toBe('http://localhost/signed-out')
    expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0')
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringContaining(`${SESSION_COOKIE_NAME}=; Max-Age=0`),
      clearedOAuthCookie,
    ])
    expect((await web.handle(request('https://evil.test/'))).status).toBe(400)
    expect((await web.handle(request('javascript:alert(1)'))).status).toBe(400)
    expect((await web.handle(request('/', 'https://evil.test'))).status).toBe(403)
    expect(
      (
        await web.handle(
          new Request('http://localhost/api/auth/signout', { method: 'POST', headers: { Origin: 'http://localhost' } }),
        )
      ).status,
    ).toBe(200)
  })
})

it.each([true, false])('reads sessions issued by auth.issueSession() with development: %s', async (development) => {
  const auth = createAuth({ adapter: MemoryAdapter(), providers: [], development, jwt: { secret: 'test-auth-secret-at-least-32-bytes' } })
  const web = createWebAuth(auth)
  const user = await auth.adapter.createUser({ name: 'Alice' })
  const { cookie, cookieName } = await auth.issueSession(user.id)
  expect(cookieName).toBe(development ? '__gau-session-token' : SESSION_COOKIE_NAME)
  const response = await web.handle(new Request('https://app.test/api/auth/session', { headers: { Cookie: cookie.split(';', 1)[0]! } }))
  expect((await response.json()).user).toMatchObject({ id: user.id, name: 'Alice' })
})

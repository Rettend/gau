import type { AnyPlugin, AuthHooks, GauPlugin, PluginKit } from '../../src'
import { describe, expect, it, vi } from 'vite-plus/test'
import { composeHooks, createAuth, createHandler, createWebAuth, ErrorCodes, GauConfigError, GauError, toClientSession } from '../../src'
import { RESERVED_AUTH_SEGMENTS } from '../../src/core/handler'
import { MemoryAdapter } from '../../src/adapters'
import { sessionClaims, bindOAuthCallback, mockProvider, STATE } from '../handler'
import { linkAccount } from '../adapters/accounts'

const secret = 'test-auth-secret-at-least-32-bytes'
const options = () => ({ adapter: MemoryAdapter(), providers: [], jwt: { secret } })

function context<K extends keyof AuthHooks>(_key: K) {
  return {} as Parameters<NonNullable<AuthHooks[K]>>[0]
}

describe('composeHooks', () => {
  it('leaves absent hooks undefined', () => {
    expect(composeHooks([undefined, {}])).toEqual({})
  })

  it('stops OAuth exchanges at the first handled response', async () => {
    const response = new Response()
    const handled = { handled: true, response } as const
    const first = vi.fn(() => ({ handled: false }) as const)
    const second = vi.fn(() => handled)
    const third = vi.fn()
    const hooks = composeHooks([first, second, third].map(onOAuthExchange => ({ onOAuthExchange })))
    expect(await hooks.onOAuthExchange!(context('onOAuthExchange'))).toBe(handled)
    expect(first).toHaveBeenCalledBefore(second)
    expect(third).not.toHaveBeenCalled()
  })

  it('maps the profile progressively without mutating the original', async () => {
    const providerUser = { id: '1', name: 'Original', email: null, emailVerified: false, avatar: null, raw: {} }
    const map = vi.fn(() => ({ name: 'Final' }))
    const hooks = composeHooks([{ mapExternalProfile: () => ({ name: 'First', avatar: 'test' }) }, { mapExternalProfile: map }])
    expect(await hooks.mapExternalProfile!({ ...context('mapExternalProfile'), providerUser })).toEqual({ name: 'Final', avatar: 'test' })
    expect(map).toHaveBeenCalledWith(expect.objectContaining({ providerUser: { ...providerUser, name: 'First', avatar: 'test' } }))
    expect(providerUser.name).toBe('Original')
  })

  it('stops link guards at the first denial', async () => {
    const allow = vi.fn(() => ({ allow: true }) as const)
    const deny = vi.fn(() => ({ allow: false }) as const)
    const skipped = vi.fn()
    const hooks = composeHooks([allow, deny, skipped].map(onBeforeLinkAccount => ({ onBeforeLinkAccount })))
    expect(await hooks.onBeforeLinkAccount!(context('onBeforeLinkAccount'))).toEqual({ allow: false })
    expect(allow).toHaveBeenCalledBefore(deny)
    expect(skipped).not.toHaveBeenCalled()
  })

  it('merges contributions in order with later fields winning', async () => {
    const first = vi.fn(() => ({ role: 'user', extra: 'test' }))
    const second = vi.fn(() => ({ role: 'admin' }))
    const hooks = composeHooks([first, second].map(onCreateUser => ({ onCreateUser })))
    expect(await hooks.onCreateUser!(context('onCreateUser'))).toEqual({ role: 'admin', extra: 'test' })
    expect(first).toHaveBeenCalledBefore(second)
  })

  it.each(['onOAuthExchange', 'mapExternalProfile', 'onBeforeLinkAccount', 'onCreateUser'] as const)(
    '%s stops on the first exception', async (key) => {
      const failure = new Error('first')
      const skipped = vi.fn()
      const hooks = composeHooks([{ [key]: () => { throw failure } }, { [key]: skipped }])
      await expect(hooks[key]!(context(key) as never)).rejects.toBe(failure)
      expect(skipped).not.toHaveBeenCalled()
    },
  )

  it.each(['onAfterLinkAccount', 'onSignIn', 'onSignOut', 'onError'] as const)(
    '%s runs every observer and rethrows the first failure', async (key) => {
      const failure = new Error('first')
      const first = vi.fn(() => { throw failure })
      const second = vi.fn(() => { throw new Error('second') })
      const third = vi.fn()
      const hooks = composeHooks([first, second, third].map(hook => ({ [key]: hook })))
      await expect(hooks[key]!(context(key) as never)).rejects.toBe(failure)
      expect(first).toHaveBeenCalledBefore(second)
      expect(second).toHaveBeenCalledBefore(third)
    },
  )

  it('returns the first onError response without skipping observers', async () => {
    const response = new Response('first')
    const later = vi.fn(() => new Response('later'))
    const hooks = composeHooks([{ onError: () => undefined }, { onError: () => response }, { onError: later }])
    expect(await hooks.onError!(context('onError'))).toBe(response)
    expect(later).toHaveBeenCalledOnce()
  })
})

describe('createAuth plugins', () => {
  const route = { method: 'GET', path: '/test-path', handler: () => new Response() } as const

  it.each([
    [[{ id: 'invalid-id' }], '"invalid-id" must have a camelCase ID'],
    [[{ id: 'test' }, { id: 'test' }], '"test" is configured more than once'],
    [[{ id: 'test', requires: ['first'] }, { id: 'first' }], '"test" requires "first" to appear earlier'],
    [[{ id: 'test', routes: [{ ...route, path: '/:param' }] }], '"test" has an invalid route'],
    [[{ id: 'test', routes: [{ ...route, path: '/foo/Bad' }] }], '"test" has an invalid route'],
    [[{ id: 'test', routes: [route, route] }], '"test" defines route "GET /test-path" more than once'],
    [[{ id: 'test', init: () => [] }], '"test" init must return a plain object'],
    [[{ id: 'test', init: () => Promise.resolve({}) }], '"test" init must return a plain object'],
    [[{ id: 'test', init: () => ({ plugins: [] }) }], '"test" adds "plugins", which already exists on auth'],
    [[{ id: 'test', init: () => ({ entry: true }) }, { id: 'another', init: () => ({ entry: false }) }], '"another" adds "entry"'],
  ])('rejects invalid plugin configuration %j', (plugins, message) => {
    expect(() => createAuth({ ...options(), plugins: plugins as AnyPlugin[] })).toThrow(GauConfigError)
    expect(() => createAuth({ ...options(), plugins: plugins as AnyPlugin[] })).toThrow(message)
  })

  it.each(RESERVED_AUTH_SEGMENTS)('reserves the %s route segment', (id) => {
    expect(() => createAuth({ ...options(), plugins: [{ id }] })).toThrow(`"${id}" uses a reserved route segment`)
  })

  it('rejects configured provider IDs', () => {
    const provider = {
      id: 'mock',
      kind: 'oauth2',
      getAuthorizationUrl: vi.fn(),
      validateCallback: vi.fn(),
    } as const
    expect(() => createAuth({ ...options(), providers: [provider], plugins: [{ id: 'mock' }] }))
      .toThrow('"mock" conflicts with a configured provider')
  })

  it('initializes dependencies in order and reuses plugins across auth instances', () => {
    const first: GauPlugin<'first', { api: { source: string } }> = {
      id: 'first',
      init: ({ auth }) => ({ source: auth.basePath }),
    }
    const second: GauPlugin<'second', { api: { read: () => string } }> = {
      id: 'second',
      requires: ['first'],
      init: ({ auth }) => ({ read: () => (auth as typeof auth & { source: string }).source }),
    }
    const plugins = [first, second] as const
    const left = createAuth({ ...options(), basePath: '/left', plugins })
    const right = createAuth({ ...options(), basePath: '/right', plugins })
    expect(left.read()).toBe('/left')
    expect(right.read()).toBe('/right')
  })

  it('composes plugin hooks before application hooks', async () => {
    const first = vi.fn(() => ({ role: 'user' }))
    const last = vi.fn(() => ({ role: 'admin' }))
    const auth = createAuth({ ...options(), plugins: [{ id: 'test', hooks: { onCreateUser: first } }], hooks: { onCreateUser: last } })
    expect(await auth.hooks.onCreateUser!(context('onCreateUser'))).toEqual({ role: 'admin' })
    expect(first).toHaveBeenCalledBefore(last)
  })

  it('provides a signer bound to a purpose, issuer, and audience', async () => {
    let kit!: PluginKit
    const plugin: GauPlugin = { id: 'test', init: context => { kit = context.kit } }
    createAuth({ ...options(), jwt: { secret, iss: 'test-issuer', aud: 'test-audience' }, plugins: [plugin] })
    const signer = kit.signer('test:one')
    const token = await signer.sign({ custom: 42, typ: 'test:two', iss: 'ignored', aud: 'ignored' })
    expect(await signer.verify(token)).toMatchObject({ custom: 42, typ: 'test:one', iss: 'test-issuer', aud: 'test-audience' })
    expect(await kit.signer('test:two').verify(token)).toBeNull()
    expect(await signer.verify(await signer.sign({ exp: 0 }))).toBeNull()
    createAuth({ ...options(), jwt: {}, plugins: [plugin] })
    expect(() => kit.signer('test:one')).toThrow(GauConfigError)
  })

  it('caps session issue and refresh at the earliest deadline', async () => {
    const makeCap = (id: string) => ({ id, session: { maxExpiry: claims => claims[id] as number | undefined } }) satisfies GauPlugin
    const auth = createAuth({ ...options(), plugins: [makeCap('first'), makeCap('second')] })
    const user = await auth.adapter.createUser({})
    const now = Math.floor(Date.now() / 1000)
    const deadline = now + 120
    const { token } = await auth.issueSession(user.id, { data: { first: now + 240, second: deadline }, ttl: 0 })
    expect(await sessionClaims(token, secret)).toMatchObject({ exp: deadline })
    const refreshed = await auth.refreshSession(token, { ttl: 1_000 })
    expect(await sessionClaims(refreshed!.token, secret)).toMatchObject({ exp: deadline })
    expect(refreshed!.maxAge).toBeLessThanOrEqual(120)
  })

  it('ends a session at an elapsed cap and reports an invalid one as a failed check', async () => {
    const config = options()
    const baseline = createAuth(config)
    const auth = createAuth({
      ...config,
      plugins: [{
        id: 'test',
        session: { maxExpiry: (claims: Readonly<Record<string, unknown>>) => {
          if (claims.deadline === 'throw') throw new Error('bad cap')
          return claims.deadline as number | undefined
        } },
      }],
    })
    const user = await baseline.adapter.createUser({})
    const elapsed = await baseline.issueSession(user.id, { data: { deadline: 0 } })
    expect(await auth.validateSession(elapsed.token)).toBeNull()
    expect(await auth.refreshSession(elapsed.token)).toBeNull()
    for (const deadline of ['invalid', 'throw']) {
      const { token } = await baseline.issueSession(user.id, { data: { deadline } })
      await expect(auth.validateSession(token)).rejects.toMatchObject({ code: ErrorCodes.SESSION_VALIDATION_FAILED })
      await expect(auth.refreshSession(token)).rejects.toMatchObject({ code: ErrorCodes.SESSION_VALIDATION_FAILED })
    }
    for (const deadline of ['invalid', 'throw', Infinity, NaN]) {
      await expect(auth.issueSession(user.id, { data: { deadline } })).rejects.toMatchObject({ code: ErrorCodes.INTERNAL_ERROR })
    }
  })

  it('checks expiry again after refresh reads the user', async () => {
    const config = options()
    const baseline = createAuth(config)
    let cap = Date.now() / 1000 + 1000
    const getUser = config.adapter.getUser
    const adapter = { ...config.adapter, async getUser(id: string) {
      cap = 0
      return getUser(id)
    } }
    const auth = createAuth({ ...config, adapter, plugins: [{ id: 'test', session: { maxExpiry: () => cap } }] })
    const user = await baseline.adapter.createUser({})
    const { token } = await baseline.issueSession(user.id)
    expect(await auth.refreshSession(token)).toBeNull()
  })

  it('derives plugin user fields without overriding core identity fields', async () => {
    const auth = createAuth({ ...options(), plugins: [{
      id: 'test',
      user: () => ({ id: 'ignored', name: 'ignored', sessionVersion: 100, role: 'admin', greeting: 'hello' }),
    }] })
    const user = await auth.adapter.createUser({ name: 'Alice', role: 'user', sessionVersion: 10 })
    const { token } = await auth.issueSession(user.id)
    expect((await auth.validateSession(token))?.user).toMatchObject({
      id: user.id, name: 'Alice', role: 'user', sessionVersion: 10, greeting: 'hello',
    })
  })

  it('mints from a snapshot without reading the adapter', async () => {
    const config = options()
    const getUser = vi.spyOn(config.adapter, 'getUser')
    const readKit = vi.fn(({ kit }: { kit: PluginKit }) => ({ kit }))
    createAuth({ ...config, plugins: [{ id: 'test', init: readKit }] })
    const { kit } = readKit.mock.results[0]!.value!
    await kit.mintSession({ id: 'snapshot', sessionVersion: 2 })
    expect(getUser).not.toHaveBeenCalled()
  })
})

describe('routes', () => {
  const root = 'https://api.example.com'
  const origin = 'https://app.example.com'

  function setup(routes: GauPlugin['routes'], development = false) {
    const onError = vi.fn()
    let initKit!: PluginKit
    const plugin: GauPlugin = { id: 'testPlugin', routes, init: ({ kit }) => { initKit = kit } }
    const auth = createAuth({
      ...options(), development, basePath: '/auth', baseURL: `${root}/prefix`, trustedOrigins: ['https://app.example.com'],
      plugins: [plugin], hooks: { onError },
    })
    const handler = createHandler(auth)
    const request = (path: string, method = 'GET', requestOrigin = origin) =>
      new Request(`${root}${path}`, { method, headers: { Origin: requestOrigin, Accept: 'application/json' } })
    return { auth, handler, request, onError, initKit }
  }

  it('dispatches exact GET and POST routes at both mounts with normal response headers', async () => {
    const { handler, request } = setup([
      { method: 'GET', path: '/ping', handler: ({ url }) => Response.json({ path: url.pathname }) },
      { method: 'POST', path: '/ping', handler: ({ cookies }) => {
        cookies.set('plugin', 'sent')
        return new Response('<p>ok</p>', { headers: { 'Content-Type': 'text/html' } })
      } },
    ])
    const get = await handler(request('/prefix/auth/testPlugin/ping?query=value'))
    expect(await get.json()).toEqual({ path: '/prefix/auth/testPlugin/ping' })
    expect(get.headers.get('Access-Control-Allow-Origin')).toBe(origin)
    expect(get.headers.get('Cache-Control')).toContain('no-store')

    const post = await handler(request('/auth/testPlugin/ping', 'POST'))
    expect(post.status).toBe(200)
    expect(post.headers.getSetCookie()).toContainEqual(expect.stringContaining('plugin=sent'))
    expect(post.headers.has('Content-Security-Policy')).toBe(false)
    expect(post.headers.get('Access-Control-Allow-Origin')).toBe(origin)
    expect(post.headers.get('Cache-Control')).toContain('no-store')

    const preflight = await handler(request('/auth/testPlugin/ping', 'OPTIONS'))
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(origin)
  })

  it('refuses an untrusted POST before the plugin runs', async () => {
    const routeHandler = vi.fn()
    const { handler, request } = setup([{ method: 'POST', path: '/ping', handler: routeHandler }])
    const response = await handler(request('/auth/testPlugin/ping', 'POST', 'https://untrusted.example.com'))
    expect(response.status).toBe(403)
    expect(routeHandler).not.toHaveBeenCalled()
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull()
  })

  it('drops staged cookies on a throw and uses normal error handling', async () => {
    const error = new GauError(ErrorCodes.INVALID_REQUEST)
    const { handler, request, onError } = setup([{ method: 'GET', path: '/fail', handler: ({ cookies }) => {
      cookies.set('plugin', 'unused')
      throw error
    } }])
    const req = request('/auth/testPlugin/fail')
    const response = await handler(req)
    expect(response.status).toBe(400)
    expect(response.headers.getSetCookie()).toEqual([])
    expect(response.headers.get('Cache-Control')).toContain('no-store')
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin)
    expect(await response.json()).toEqual(error.toJSON())
    expect(onError).toHaveBeenCalledExactlyOnceWith({ error, request: req })
  })

  it.each([['GET', '/missing'], ['POST', '/ping'], ['DELETE', '/ping']])(
    'treats %s %s like an unknown core route', async (method, path) => {
      const { handler, request } = setup([{ method: 'GET', path: '/ping', handler: () => Response.json({ ok: true }) }])
      const response = await handler(request(`/auth/testPlugin${path}`, method))
      const unknown = await handler(request(`/auth/missing${path}`, method))
      expect(response.status).toBe(unknown.status)
      expect(await response.json()).toEqual(await unknown.json())
    },
  )

  it('gives plugin routes the auth instance and validates at most once per request', async () => {
    let configured: unknown
    const { auth, initKit } = setup([{ method: 'GET', path: '/session', handler: async ({ auth, getServerSession, kit }) => {
      const server = await getServerSession()
      const client = toClientSession(server, auth)
      expect(await getServerSession()).toBe(server)
      expect(kit).toBe(initKit)
      expect(auth).toBe(configured)
      if (server) {
        expect(server.session.privateClaim).toBe('secret')
        expect(server.accounts[0]?.accessToken).toBe('secret')
        expect(client.session).not.toHaveProperty('privateClaim')
        expect(client.accounts).toEqual([{ provider: 'mock', providerAccountId: '123', canUnlink: false }])
      }
      else {
        expect(server).toBeNull()
      }
      return Response.json({ development: auth.development, id: client.user?.id ?? null })
    } }], true)
    const user = await auth.adapter.createUser({})
    await linkAccount(auth.adapter, { userId: user.id, provider: 'mock', providerAccountId: '123', accessToken: 'secret' })
    const { token } = await auth.issueSession(user.id, { data: { privateClaim: 'secret' } })
    const validate = vi.spyOn(auth, 'validateSession')
    configured = auth
    const { handle } = createWebAuth(auth)
    const response = await handle(new Request(`${root}/auth/testPlugin/session`, { headers: { Cookie: `__gau-session-token=${token}` } }))
    expect(await response.json()).toEqual({ development: true, id: user.id })
    expect(validate).toHaveBeenCalledExactlyOnceWith(token)
    const anonymous = await handle(new Request(`${root}/auth/testPlugin/session`))
    expect(await anonymous.json()).toEqual({ development: true, id: null })
    expect(validate).toHaveBeenCalledOnce()
  })
})

describe('plugin session projection', () => {
  it('projects only declared plugin fields without exposing tokens or overwriting core fields', async () => {
    const plugin: GauPlugin<'test', { user: { label: string }, session: { publicName?: string } }> = {
      id: 'test',
      user: user => ({ label: `Hello ${user.name}`, emailVerified: false, id: 'forged', sessionVersion: 99 }),
      session: { toClient: claims => {
        expect(claims).not.toHaveProperty('id')
        return {
          publicName: typeof claims.publicName === 'string' ? claims.publicName : undefined,
          id: 'hidden', sub: 'forged', exp: 0, iat: 0,
        }
      } },
    }
    const auth = createAuth({ ...options(), providers: [mockProvider], plugins: [plugin] })
    const user = await auth.adapter.createUser({ name: 'Alice', emailVerified: true, sessionVersion: 1 })
    await linkAccount(auth.adapter, { userId: user.id, provider: 'mock', providerAccountId: 'provider-id', accessToken: 'private-token' })
    const { token } = await auth.issueSession(user.id, { data: { id: 'reserved', publicName: 'test', secretClaim: 'secret' } })
    const request = new Request('https://app.example.com/api/auth/session', { headers: { Authorization: `Bearer ${token}` } })
    const response = await createHandler(auth)(request)
    expect(response.status).toBe(200)
    const input = await auth.validateSession(token)
    expect(input?.session).not.toHaveProperty('id')
    const client = await response.json()
    expect(client.user).toMatchObject({ id: user.id, name: 'Alice', emailVerified: true, label: 'Hello Alice' })
    expect(client.user).not.toHaveProperty('sessionVersion')
    expect(client.session).toEqual({ sub: user.id, iat: input?.session?.iat, exp: input?.session?.exp, publicName: 'test' })
    expect(client.accounts).toEqual([{ provider: 'mock', providerAccountId: 'provider-id', canUnlink: false }])
    expect(client.providers).toEqual(['mock'])
    expect(JSON.parse(JSON.stringify(await createWebAuth(auth).getSession(request)))).toEqual(client)
  })

  it('projects plugin user fields in OAuth callback JSON', async () => {
    const auth = createAuth({
      ...options(), providers: [mockProvider], plugins: [{ id: 'test', user: () => ({ label: 'hello' }) }],
    })
    const request = new Request(
      `https://app.example.com/api/auth/callback/mock?state=${STATE}&code=code&redirect=false`,
    )
    await bindOAuthCallback(auth, request)
    const response = await createHandler(auth)(request)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ user: { label: 'hello', email: 'user@provider.com' } })
  })

  it.each(['user', 'session'] as const)('fails closed when the %s projection throws', async (field) => {
    const cause = new Error('private error')
    const fail = () => { throw cause }
    const plugin: GauPlugin = field === 'user' ? { id: 'test', user: fail } : { id: 'test', session: { toClient: fail } }
    const auth = createAuth({ ...options(), plugins: [plugin] })
    const user = await auth.adapter.createUser({})
    const { token } = await auth.issueSession(user.id)
    const request = new Request('https://app.example.com/api/auth/session', { headers: { Authorization: `Bearer ${token}` } })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await createHandler(auth)(request)
      expect(response.status).toBe(500)
      expect(await response.text()).not.toContain('private error')
      await expect(createWebAuth(auth).getSession(request)).rejects.toMatchObject({
        code: field === 'user' ? ErrorCodes.SESSION_VALIDATION_FAILED : ErrorCodes.INTERNAL_ERROR,
      })
    } finally {
      log.mockRestore()
    }
  })
})

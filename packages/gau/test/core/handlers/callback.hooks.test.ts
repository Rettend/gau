import type { Auth } from '../../../src/core/createAuth'
import type { AfterLinkAccountContext, OAuthExchangeContext, SignInContext } from '../../../src/core/hooks'
import type { OAuth2Provider } from '../../../src/oauth'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters'
import { parseCookies, SESSION_COOKIE_NAME } from '../../../src/core/cookies'
import { createAuth } from '../../../src/core/createAuth'
import { ErrorCodes } from '../../../src/core/errors'
import { handleCallback } from '../../../src/core/handlers/callback'
import { bindOAuthCallback, clearedOAuthCookie, STATE } from '../../handler'
import { linkAccount, updateAccount } from '../../adapters/accounts'

function makeProvider(overrides: Partial<OAuth2Provider<'mock'>> = {}): OAuth2Provider<'mock'> {
  const base: OAuth2Provider<'mock'> = {
    id: 'mock',
    kind: 'oauth2',
    getAuthorizationUrl: vi.fn().mockResolvedValue(new URL('https://provider.com/auth')),
    validateCallback: vi.fn().mockResolvedValue({
      user: { id: 'provider-user-id', name: 'Provider User', email: 'user@provider.com', emailVerified: true, avatar: 'https://avatar.url', raw: {} },
      tokens: {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        idToken: 'id-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        scope: 'read',
        tokenType: 'Bearer',
      },
    }),
  }
  return { ...base, ...overrides }
}

async function makeRequest(auth: Auth, opts: { redirectFalse?: boolean } = {}) {
  const url = new URL(`http://localhost/api/auth/callback/mock`)
  url.searchParams.set('code', 'code123')
  url.searchParams.set('state', STATE)
  if (opts.redirectFalse)
    url.searchParams.set('redirect', 'false')
  const req = new Request(url.toString())
  await bindOAuthCallback(auth, req, { callbackUri: 'uri' })
  return req
}

describe('callback hooks', () => {
  let auth: Auth
  let provider: OAuth2Provider<'mock'>

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('issues a session that ends when an observer signs the user out everywhere', async () => {
    const adapter = MemoryAdapter()
    auth = createAuth({
      adapter,
      providers: [makeProvider()],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
      hooks: {
        async onSignIn({ user }) {
          await auth.revokeSessions(user.id)
        },
      },
    })
    const response = await handleCallback(await makeRequest(auth, { redirectFalse: true }), auth, 'mock')
    expect(response.status).toBe(200)
    const token = parseCookies(
      response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`)),
    ).get(SESSION_COOKIE_NAME)!
    expect(token).toBeTruthy()
    expect(await auth.validateSession(token)).toBeNull()
  })

  it('onOAuthExchange can short-circuit with a custom response', async () => {
    const adapter = MemoryAdapter()
    provider = makeProvider()
    const onOAuthExchange = vi.fn(async ({ cookies }: OAuthExchangeContext) => {
      cookies.set('exchange-result', 'handled')
      return { handled: true as const, response: new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'Content-Type': 'application/json' } }) }
    })
    auth = createAuth({
      adapter,
      providers: [provider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      hooks: { onOAuthExchange },
    })

    const req = await makeRequest(auth)

    const res = await handleCallback(req, auth, 'mock')
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body).toEqual({ ok: true })

    const cookies = res.headers.getSetCookie()
    expect(cookies).toEqual([
      expect.stringContaining('exchange-result=handled'),
      clearedOAuthCookie,
    ])

    const u = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(u).toBeNull()

    expect(onOAuthExchange).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      request: req, providerId: 'mock', state: STATE, code: 'code123', codeVerifier: expect.any(String),
      callbackUri: 'uri', redirectTo: '/', cookies: expect.any(Object), providerUser: expect.objectContaining({ id: 'provider-user-id' }),
      tokens: expect.any(Object), isLinking: false, sessionUserId: undefined,
    }))
  })

  it.each([
    ['blank', ' '],
    ['empty', ''],
    ['"undefined"', 'undefined'],
    ['"null"', 'null'],
    ['missing', undefined],
    ['non-string', 42],
    ['null', null],
  ])('refuses a %s provider account ID before any hook or adapter access', async (_name, id) => {
    const adapter = MemoryAdapter()
    const user = { id, name: 'Provider User', email: 'user@provider.com', emailVerified: true, avatar: null, raw: {} } as any
    provider = makeProvider({ validateCallback: vi.fn().mockResolvedValue({ user, tokens: null }) })
    const onOAuthExchange = vi.fn()
    const mapExternalProfile = vi.fn()
    auth = createAuth({
      adapter,
      providers: [provider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      hooks: { onOAuthExchange, mapExternalProfile },
    })
    const req = await makeRequest(auth)
    const userCalls = [
      vi.spyOn(adapter, 'getUserByAccount'),
      vi.spyOn(adapter, 'getUserByEmail'),
      vi.spyOn(adapter, 'createUser'),
      vi.spyOn(adapter, 'createUserWithAccount'),
      vi.spyOn(adapter, 'commitSignIn'),
    ]

    const res = await handleCallback(req, auth, 'mock')

    expect(res.status).toBe(400)
    expect(await res.text()).toContain(ErrorCodes.TOKEN_INVALID)
    expect(res.headers.getSetCookie().some(c => c.startsWith(SESSION_COOKIE_NAME))).toBe(false)
    expect(onOAuthExchange).not.toHaveBeenCalled()
    expect(mapExternalProfile).not.toHaveBeenCalled()
    for (const spy of userCalls)
      expect(spy).not.toHaveBeenCalled()
  })

  it('maps display fields but does not change provider identity or verify a different email', async () => {
    const adapter = MemoryAdapter()
    provider = makeProvider()
    const mapExternalProfile = vi.fn(async () => ({
      id: 'different-id',
      name: 'Mapped Name',
      email: 'mapped@example.com',
      emailVerified: true,
      avatar: 'https://mapped.example/avatar.png',
    }))
    auth = createAuth({
      adapter,
      providers: [provider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      hooks: { mapExternalProfile },
    })

    const req = await makeRequest(auth, { redirectFalse: true })
    const res = await handleCallback(req, auth, 'mock')
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.user.name).toBe('Mapped Name')
    expect(json.user.email).toBeNull()
    expect(json.user.emailVerified).toBe(false)
    expect(json.user.image).toBe('https://mapped.example/avatar.png')
    expect(await auth.adapter.getUserByAccount('mock', 'provider-user-id')).toMatchObject({ id: json.user.id })
    expect(await auth.adapter.getUserByAccount('mock', 'different-id')).toBeNull()

    expect(mapExternalProfile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      request: req, providerId: 'mock', providerUser: expect.objectContaining({ id: 'provider-user-id' }),
      tokens: expect.any(Object), isLinking: false,
    }))
  })

  it('enforces provider linkOnly by blocking sign-in', async () => {
    const adapter = MemoryAdapter()
    provider = makeProvider({ linkOnly: true })
    auth = createAuth({
      adapter,
      providers: [provider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
    })

    const req = await makeRequest(auth)
    const response = await handleCallback(req, auth, 'mock')
    expect(response.status).toBe(400)
    expect(await response.text()).toContain(ErrorCodes.LINK_ONLY_PROVIDER)

    const u = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(u).toBeNull()
  })

  it('onBeforeLinkAccount can block linking with custom response', async () => {
    const adapter = MemoryAdapter()
    provider = makeProvider()
    const onBefore = vi.fn(async () => ({ allow: false as const, response: new Response('blocked', { status: 418 }) }))
    auth = createAuth({
      adapter,
      providers: [provider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      hooks: { onBeforeLinkAccount: onBefore },
    })

    const req = await makeRequest(auth)

    const res = await handleCallback(req, auth, 'mock')
    expect(res.status).toBe(418)
    const text = await res.text()
    expect(text).toBe('blocked')

    const cookies = res.headers.getSetCookie()
    expect(cookies).toEqual([clearedOAuthCookie])

    expect(onBefore).toHaveBeenCalledTimes(1)

    const u = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(u).toBeNull()
    expect(await auth.adapter.getUserByEmail('user@provider.com')).toBeNull()
  })

  it('onBeforeLinkAccount without response returns 403 and does not link', async () => {
    const adapter = MemoryAdapter()
    provider = makeProvider()
    const onBefore = vi.fn(async () => ({ allow: false as const }))
    auth = createAuth({
      adapter,
      providers: [provider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      hooks: { onBeforeLinkAccount: onBefore },
    })

    const req = await makeRequest(auth)
    const response = await handleCallback(req, auth, 'mock')
    expect(response.status).toBe(403)
    expect(await response.text()).toContain(ErrorCodes.LINKING_NOT_ALLOWED)

    const u = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(u).toBeNull()
    expect(await auth.adapter.getUserByEmail('user@provider.com')).toBeNull()
  })

  it('onAfterLinkAccount sees committed user and account data for creation and token update', async () => {
    const adapter = MemoryAdapter()
    provider = makeProvider()
    const observed: { owner: unknown, account: unknown }[] = []
    const onAfter = vi.fn(async ({ userId, providerId, account }: AfterLinkAccountContext) => {
      observed.push({
        owner: (await adapter.getUserByAccount(providerId, account.providerAccountId))?.id,
        account: (await adapter.getAccounts(userId))[0],
      })
    })

    auth = createAuth({
      adapter,
      providers: [provider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      hooks: { onAfterLinkAccount: onAfter },
    })

    const req1 = await makeRequest(auth)
    const res1 = await handleCallback(req1, auth, 'mock')
    expect(res1.status).toBe(302)
    const user = (await adapter.getUserByAccount('mock', 'provider-user-id'))!

    expect(onAfter).toHaveBeenNthCalledWith(1, expect.objectContaining({
      action: 'link', method: 'oauth', userId: user.id, request: req1, providerId: 'mock',
      isLinking: false, tokens: expect.any(Object), providerUser: expect.objectContaining({ id: 'provider-user-id' }),
      account: expect.objectContaining({ userId: user.id, provider: 'mock', providerAccountId: 'provider-user-id', accessToken: 'access-token' }),
    }))

    await updateAccount(adapter, { userId: user.id, provider: 'mock', providerAccountId: 'provider-user-id', accessToken: 'old-token' })
    const req2 = await makeRequest(auth)
    const res2 = await handleCallback(req2, auth, 'mock')
    expect(res2.status).toBe(302)

    expect(onAfter).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'update' }))
    expect(observed).toEqual(onAfter.mock.calls.map(([context]) => ({ owner: user.id, account: context.account })))
    expect(observed[1]?.account).toMatchObject({ accessToken: 'access-token' })
  })

  it('writes onCreateUser fields without replacing identity fields', async () => {
    const onCreateUser = vi.fn(() => ({
      id: 'forged', email: 'forged@example.com', emailVerified: false, sessionVersion: 100,
      role: 'member', name: 'Name override', tenantId: 'example',
    }))
    const auth = createAuth({
      adapter: MemoryAdapter(), providers: [makeProvider()], jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
      hooks: { onCreateUser },
    })
    const request = await makeRequest(auth)
    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(302)
    expect(onCreateUser).toHaveBeenCalledExactlyOnceWith({
      request, providerId: 'mock', email: 'user@provider.com', profile: expect.objectContaining({ email: 'user@provider.com' }),
    })
    const user = await auth.adapter.getUserByEmail('user@provider.com')
    expect(user).toMatchObject({ emailVerified: true, role: 'member', name: 'Name override', tenantId: 'example' })
    expect(user?.sessionVersion).toBe(0)
    expect(user?.id).not.toBe('forged')
  })

  it('gives onCreateUser a null email when the provider did not verify it', async () => {
    const onCreateUser = vi.fn(() => ({}))
    const provider = makeProvider({
      validateCallback: vi.fn(async () => ({
        user: { id: 'provider-user-id', name: 'Provider User', email: 'admin@company.com', emailVerified: false, avatar: null, raw: {} },
        tokens: { accessToken: 'access-token' },
      })),
    })
    const auth = createAuth({
      adapter: MemoryAdapter(), providers: [provider], jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
      hooks: { onCreateUser },
    })
    const request = await makeRequest(auth)
    expect((await handleCallback(request, auth, 'mock')).status).toBe(302)
    expect(onCreateUser).toHaveBeenCalledExactlyOnceWith({
      request, providerId: 'mock', email: null,
      profile: expect.objectContaining({ email: 'admin@company.com', emailVerified: false }),
    })
  })

  it('stores a custom provider\'s plain tokens and passes the same object to hooks', async () => {
    const tokens = {
      accessToken: 'plain-access', refreshToken: 'plain-refresh', idToken: 'plain-id',
      expiresAt: 2_000_000_000, tokenType: 'Bearer', scope: 'read write',
    }
    const provider = makeProvider({
      validateCallback: vi.fn(async () => ({
        user: { id: 'provider-user-id', name: 'Provider User', email: 'user@provider.com', emailVerified: true, avatar: null, raw: {} },
        tokens,
      })),
    })
    const seen: unknown[] = []
    const auth = createAuth({
      adapter: MemoryAdapter(), providers: [provider], jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
      hooks: {
        onOAuthExchange: (context) => { seen.push(context.tokens); return { handled: false } },
        mapExternalProfile: (context) => { seen.push(context.tokens) },
        onBeforeLinkAccount: (context) => { seen.push(context.tokens) },
      },
    })
    const request = await makeRequest(auth)
    expect((await handleCallback(request, auth, 'mock')).status).toBe(302)
    expect(seen).toEqual([tokens, tokens, tokens])
    const user = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(await auth.adapter.getAccounts(user!.id)).toMatchObject([{ provider: 'mock', ...tokens }])
  })

  it.each(['new user', 'returning user', 'link'] as const)('observes completed OAuth sign-in: %s', async (flow) => {
    const onSignIn = vi.fn(({ cookies }: SignInContext) => cookies.set('sign-in', flow))
    const auth = createAuth({
      adapter: MemoryAdapter(), providers: [makeProvider()], jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
      hooks: { onSignIn },
    })
    const request = new Request(`http://localhost/api/auth/callback/mock?code=code&state=${STATE}&redirect=false`)
    const existing = flow === 'new user' ? null : await auth.adapter.createUser({ name: 'Existing' })
    if (flow === 'returning user')
      await linkAccount(auth.adapter, { userId: existing!.id, provider: 'mock', providerAccountId: 'provider-user-id' })
    if (flow === 'link')
      await bindOAuthCallback(auth, request, { linkUserId: existing!.id }, `${SESSION_COOKIE_NAME}=${(await auth.issueSession(existing!.id)).token}`)
    else
      await bindOAuthCallback(auth, request)

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(200)
    const user = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(user?.id).toBe(existing?.id ?? (await response.json()).user.id)
    expect(onSignIn).toHaveBeenCalledExactlyOnceWith({
      auth, request, user, method: 'oauth', providerId: 'mock', isLinking: flow === 'link',
      isNewUser: flow === 'new user', cookies: expect.any(Object),
    })
    expect(response.headers.getSetCookie()).toContainEqual(expect.stringContaining(`sign-in=${encodeURIComponent(flow)}`))
  })

  it('signs in and reports a sign-in observer failure, including an invalid cookie', async () => {
    const onError = vi.fn()
    const after = vi.fn()
    const auth = createAuth({
      adapter: MemoryAdapter(), providers: [makeProvider()], jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
      plugins: [{ id: 'test', hooks: { onSignIn: ({ cookies }: SignInContext) => cookies.set('bad;cookie', 'value') } }],
      hooks: { onSignIn: after, onError },
    })
    const request = await makeRequest(auth)
    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(302)
    expect(response.headers.getSetCookie()).toContainEqual(expect.stringContaining(`${SESSION_COOKIE_NAME}=`))
    expect(after).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledExactlyOnceWith({
      error: expect.objectContaining({ code: ErrorCodes.AUTH_HOOK_FAILED, cause: expect.any(TypeError) }), request,
    })
  })

  it.each(['onOAuthExchange', 'mapExternalProfile', 'onBeforeLinkAccount', 'onCreateUser'] as const)(
    'fails closed when %s throws or rejects before creating a user',
    async (name) => {
      for (const failure of ['throw', 'reject']) {
        const cause = new Error('private-hook-error')
        const onError = vi.fn()
        const hook = vi.fn((context: unknown) => {
          if (name === 'onOAuthExchange')
            (context as OAuthExchangeContext).cookies.set('staged', 'private-hook-cookie')
          if (failure === 'throw') throw cause
          return Promise.reject(cause)
        })
        const auth = createAuth({
          adapter: MemoryAdapter(),
          providers: [makeProvider()],
          jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
          hooks: { [name]: hook, onError },
        })
        const create = vi.spyOn(auth.adapter, 'createUserWithAccount')
        const request = await makeRequest(auth)
        const response = await handleCallback(request, auth, 'mock')
        expect(response.status).toBe(403)
        const body = await response.text()
        expect(body).toContain('AUTH_HOOK_FAILED')
        expect(body).not.toContain('private-hook-error')
        expect(response.headers.getSetCookie()).toEqual([clearedOAuthCookie])
        expect(hook).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ request, providerId: 'mock' }))
        expect(onError).toHaveBeenCalledExactlyOnceWith({
          error: expect.objectContaining({ code: 'AUTH_HOOK_FAILED', cause }), request,
        })
        expect(create).not.toHaveBeenCalled()
        expect(await auth.adapter.getUserByEmail('user@provider.com')).toBeNull()
        expect(await auth.adapter.getUserByAccount('mock', 'provider-user-id')).toBeNull()
      }
    },
  )

  it.each(['throws', 'rejects'] as const)('signs in after a post-write observer %s and reports the failure', async (failure) => {
    const cause = new Error('private-error')
    const onError = vi.fn(() => new Response('ignored observer error response', { status: 500 }))
    const onAfter = vi.fn(() => {
      if (failure === 'throws') throw cause
      return Promise.reject(cause)
    })
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [makeProvider()],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
      hooks: { onAfterLinkAccount: onAfter, onError },
    })
    const user = await auth.adapter.createUser({ email: 'user@provider.com', emailVerified: false })
    await linkAccount(auth.adapter, { userId: user.id, provider: 'mock', providerAccountId: 'provider-user-id', accessToken: 'old' })
    const request = await makeRequest(auth, { redirectFalse: true })
    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ user: { id: user.id, emailVerified: true } })
    expect(response.headers.getSetCookie()).toContainEqual(expect.stringContaining(`${SESSION_COOKIE_NAME}=`))
    expect(onError).toHaveBeenCalledExactlyOnceWith({
      error: expect.objectContaining({ code: ErrorCodes.AUTH_HOOK_FAILED, cause }), request,
    })
    expect(await auth.adapter.getAccounts(user.id)).toMatchObject([{ accessToken: 'access-token' }])
    expect(await auth.adapter.getUser(user.id)).toMatchObject({ emailVerified: true })
  })

  it.each(['create', 'link', 'update'] as const)('does not observe a failed account %s', async (action) => {
    const onAfter = vi.fn()
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [makeProvider()],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      hooks: { onAfterLinkAccount: onAfter },
    })
    const identity = { provider: 'mock', providerAccountId: 'provider-user-id' }
    if (action === 'create') {
      vi.spyOn(auth.adapter, 'createUserWithAccount').mockRejectedValueOnce(new Error('write failed'))
    }
    else {
      const user = await auth.adapter.createUser({ email: 'user@provider.com', emailVerified: true })
      if (action === 'update')
        await linkAccount(auth.adapter, { ...identity, userId: user.id, accessToken: 'previous-token' })
      vi.spyOn(auth.adapter, 'commitSignIn').mockRejectedValueOnce(new Error('write failed'))
    }
    const response = await handleCallback(await makeRequest(auth), auth, 'mock')
    expect(response.status).toBe(500)
    expect(onAfter).not.toHaveBeenCalled()
  })
})

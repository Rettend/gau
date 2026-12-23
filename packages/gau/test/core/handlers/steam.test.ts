import type { Auth, AuthProvider, CreateAuthOptions } from '../../../src'
import { authInternals } from '../../../src/core/authInternals'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters'
import { createAuth, createHandler } from '../../../src'
import { SESSION_COOKIE_NAME } from '../../../src/core/cookies'
import { ChatGPT, Steam } from '../../../src/oauth'
import { steamAssertion, steamEndpoint, steamid, steamVerification } from '../../oauth/steam.fixture'
import { clearedOAuthCookie, confirmLink, providerLocation, readOAuthCookie, readPageRedirect } from '../../handler'
import { linkAccount, updateAccount } from '../../adapters/accounts'

describe('Steam handler flow', () => {
  let auth: Auth
  let handler: ReturnType<typeof createHandler>
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
  beforeEach(() => {
    fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(steamVerification))
    vi.stubGlobal('fetch', fetchMock)
    configure()
  })
  function configure(options: Partial<CreateAuthOptions<AuthProvider[]>> = {}) {
    auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [Steam()],
      jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' },
      redirectSchemes: ['gau:'],
      ...options,
    })
    handler = createHandler(auth)
  }
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function start(path = `${auth.basePath}/steam?redirectTo=/dashboard`, token?: string) {
    let response = await handler(
      new Request(`https://app.example${path}`, {
        headers: token ? { Cookie: `${SESSION_COOKIE_NAME}=${token}` } : undefined,
      }),
    )
    // A link opened by a browser without the account's session asks for confirmation first.
    if (response.status === 200)
      response = await confirmLink(handler, await response.text(), 'https://app.example')
    expect(response.status).toBe(path.includes('link_code=') ? 200 : 302)
    const url = new URL(await providerLocation(response))
    const binding = readOAuthCookie(response)
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith(binding))!
    return { url, cookie, binding, returnTo: url.searchParams.get('openid.return_to')! }
  }
  function callback(returnTo: string, binding: string, overrides: Record<string, string | undefined> = {}) {
    return handler(new Request(steamAssertion(returnTo, overrides), { headers: { Cookie: binding } }))
  }
  function sessionToken(response: Response) {
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`))!
    return decodeURIComponent(cookie.split(';')[0]!.slice(SESSION_COOKIE_NAME.length + 1))
  }
  function expectCleared(response: Response) {
    expect(response.headers.getSetCookie()).toContainEqual(clearedOAuthCookie)
  }

  it('signs in without tokens or email, stores browser-bound state, and exposes normal safe sessions', async () => {
    const provider = Steam()
    const validateAssertion = vi.spyOn(provider, 'validateCallback')
    configure({ providers: [provider] })
    expect(auth.providerMap.get('steam')?.kind).toBe('openid2')
    const set = vi.spyOn(auth.adapter.verification, 'set')
    const transaction = await start()
    expect(transaction.url.origin + transaction.url.pathname).toBe(steamEndpoint)
    expect(transaction.cookie).toContain('HttpOnly')
    expect(transaction.cookie).toContain('Secure')
    expect(transaction.cookie).toContain('SameSite=Lax')
    const state = new URL(transaction.returnTo).searchParams.get('state')!
    const response = await callback(transaction.returnTo, transaction.binding)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/dashboard')
    expectCleared(response)
    const user = (await auth.adapter.getUserByAccount('steam', steamid))!
    expect(user).toMatchObject({ name: steamid, email: null, emailVerified: false, image: null })
    const accounts = await auth.adapter.getAccounts(user.id)
    expect(accounts).toHaveLength(1)
    expect(accounts[0]).toMatchObject({
      provider: 'steam',
      providerAccountId: steamid,
      type: 'openid',
      accessToken: null,
      refreshToken: null,
      idToken: null,
      tokenType: null,
      scope: null,
    })
    expect(await auth.getAccessToken(user.id, 'steam')).toBeNull()
    const token = sessionToken(response)
    expect((await auth.validateSession(token))?.user?.id).toBe(user.id)
    const session = await handler(
      new Request('https://app.example/api/auth/session', { headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` } }),
    )
    const clientSession = await session.json()
    expect(clientSession.user.id).toBe(user.id)
    expect(clientSession.session.id).toBeUndefined()
    expect(JSON.stringify(clientSession)).not.toContain(token)
    expect(JSON.stringify(clientSession)).not.toContain('signature')
    expect(validateAssertion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      returnTo: transaction.returnTo, state, url: expect.any(URL), request: expect.any(Request),
    }))
    expect(validateAssertion.mock.calls[0]![0]).not.toHaveProperty('nonce')
    expect(validateAssertion.mock.calls[0]![0]).not.toHaveProperty('code')
    expect(validateAssertion.mock.calls[0]![0]).not.toHaveProperty('codeVerifier')
    expect(set).not.toHaveBeenCalled()
  })

  it('reuses the same account on repeat login and clears any previously stored tokens', async () => {
    const first = await start()
    await callback(first.returnTo, first.binding)
    const user = (await auth.adapter.getUserByAccount('steam', steamid))!
    await updateAccount(auth.adapter, {
      userId: user.id,
      provider: 'steam',
      providerAccountId: steamid,
      accessToken: 'old',
      refreshToken: 'old',
      idToken: 'old',
      expiresAt: 123,
    })
    const second = await start()
    expect((await callback(second.returnTo, second.binding)).status).toBe(302)
    expect((await auth.adapter.getUserByAccount('steam', steamid))?.id).toBe(user.id)
    expect(await auth.adapter.getAccounts(user.id)).toHaveLength(1)
    expect((await auth.adapter.getAccounts(user.id))[0]).toMatchObject({
      accessToken: null,
      refreshToken: null,
      idToken: null,
      expiresAt: null,
    })
  })

  it('finishes a sign-in started before signing key rotation', async () => {
    const transaction = await start()
    handler = createHandler(createAuth({
      adapter: { ...MemoryAdapter(), verification: auth.adapter.verification },
      providers: [Steam()],
      jwt: { secret: ['new-test-auth-secret-at-least-32-bytes', 'test-auth-secret-at-least-32-bytes'] },
    }))
    const response = await callback(transaction.returnTo, transaction.binding)
    expect(response.status).toBe(302)
    expectCleared(response)
  })

  it('takes the attempt out of the browser and relies on Steam to refuse a used assertion', async () => {
    const transaction = await start()
    const response = await callback(transaction.returnTo, transaction.binding)
    expect(response.status).toBe(302)
    expectCleared(response)
    expect((await callback(transaction.returnTo, '')).status).toBe(403)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fetchMock.mockResolvedValueOnce(new Response(steamVerification.replace('is_valid:true', 'is_valid:false')))
    const copied = await callback(transaction.returnTo, transaction.binding)
    expect(copied.status).toBe(400)
    expect(copied.headers.getSetCookie().some((value) => value.startsWith(SESSION_COOKIE_NAME))).toBe(false)
  })

  it('rejects missing, expired, and mismatched browser transactions', async () => {
    const first = await start()
    const second = await start()
    expect((await callback(first.returnTo, '')).status).toBe(403)
    expect((await callback(first.returnTo, second.binding)).status).toBe(403)
    vi.useFakeTimers({ now: Date.now() + 600_000, toFake: ['Date'] })
    expect((await callback(first.returnTo, first.binding)).status).toBe(403)
    vi.useRealTimers()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['state', 'duplicate state', 'duplicate OpenID', 'return_to', 'endpoint'])(
    'refuses invalid callbacks and clears only the cookie of their own attempt (%s)',
    async (change) => {
      const transaction = await start()
      const url = steamAssertion(transaction.returnTo)
      if (change === 'state') url.searchParams.set('state', 'wrong')
      if (change === 'duplicate state') url.searchParams.append('state', url.searchParams.get('state')!)
      if (change === 'duplicate OpenID')
        url.searchParams.append('openid.identity', url.searchParams.get('openid.identity')!)
      if (change === 'return_to') url.searchParams.set('openid.return_to', 'https://evil.example')
      if (change === 'endpoint') url.searchParams.set('openid.op_endpoint', 'https://evil.example')
      const response = await handler(new Request(url, { headers: { Cookie: transaction.binding } }))
      expect(response.status).toBe(change.includes('state') ? 403 : 400)
      if (change.includes('state')) expect(response.headers.getSetCookie()).toEqual([])
      else expectCleared(response)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await auth.adapter.getUserByAccount('steam', steamid)).toBeNull()
    },
  )

  it('rejects cross-provider transactions without contacting either provider', async () => {
    configure({ providers: [Steam(), ChatGPT({ clientId: 'client' })] })
    const transaction = await start()
    const url = steamAssertion(transaction.returnTo)
    url.pathname = '/api/auth/callback/chatgpt'
    const response = await handler(new Request(url, { headers: { Cookie: transaction.binding } }))
    expect(response.status).toBe(403)
    expectCleared(response)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('handles cancellation through the existing error hook and clears the transaction', async () => {
    const errorHook = vi.fn(({ error }) => Response.json({ code: error.code }, { status: error.status }))
    configure({ hooks: { onError: errorHook } })
    const transaction = await start()
    const cancelled = new URL(transaction.returnTo)
    cancelled.searchParams.set('openid.ns', 'http://specs.openid.net/auth/2.0')
    cancelled.searchParams.set('openid.mode', 'cancel')
    const response = await handler(new Request(cancelled, { headers: { Cookie: transaction.binding } }))
    expect(await response.json()).toEqual({ code: 'OAUTH_CANCELLED' })
    expectCleared(response)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['/settings', 'gau://oauth/callback'])('returns to the app after cancellation (%s)', async (redirectTo) => {
    // Without a client challenge, only cookie sessions can return to an app scheme.
    configure({ session: { strategy: 'cookie' } })
    const transaction = await start(`/api/auth/steam?redirectTo=${encodeURIComponent(redirectTo)}`)
    const cancelled = new URL(transaction.returnTo)
    cancelled.searchParams.set('openid.ns', 'http://specs.openid.net/auth/2.0')
    cancelled.searchParams.set('openid.mode', 'cancel')
    const response = await handler(new Request(cancelled, { headers: { Cookie: transaction.binding } }))
    expect(response.status).toBe(400)
    expect(await response.text()).toContain(`href="${redirectTo}"`)
    expectCleared(response)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('falls back to root when the stored cancel redirect scheme is no longer allowed', async () => {
    configure({ session: { strategy: 'cookie' } })
    const transaction = await start('/api/auth/steam?redirectTo=gau://oauth/callback')
    configure({ adapter: auth.adapter, session: { strategy: 'cookie' }, redirectSchemes: [] })
    const cancelled = new URL(transaction.returnTo)
    cancelled.searchParams.set('openid.ns', 'http://specs.openid.net/auth/2.0')
    cancelled.searchParams.set('openid.mode', 'cancel')
    const response = await handler(new Request(cancelled, { headers: { Cookie: transaction.binding } }))
    const html = await response.text()
    expect(response.status).toBe(400)
    expect(html).toContain('href="/"')
    expect(html).not.toContain('gau://')
    expectCleared(response)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('uses only the stored app return target on assertion errors', async () => {
    const transaction = await start()
    const url = steamAssertion(transaction.returnTo)
    url.searchParams.set('redirectTo', 'https://evil.example')
    const response = await handler(new Request(url, { headers: { Cookie: transaction.binding } }))
    const html = await response.text()
    expect(response.status).toBe(400)
    expect(html).toContain('href="/dashboard"')
    expect(html).not.toContain('https://evil.example')
    expectCleared(response)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ['an internal HTTP address', 'https://app.example', 'http://internal:3000'],
    ['a stripped path prefix', 'https://app.example/portal', 'http://internal:3000'],
  ])('accepts a callback that reaches the server through %s', async (_name, baseURL, internal) => {
    configure({ baseURL })
    const transaction = await start()
    expect(transaction.returnTo).toContain(`${baseURL}/api/auth/callback/steam?state=`)
    const { search } = steamAssertion(transaction.returnTo)
    const response = await handler(
      new Request(`${internal}/api/auth/callback/steam${search}`, { headers: { Cookie: transaction.binding } }),
    )
    expect(response.status).toBe(302)
    expect(await auth.adapter.getUserByAccount('steam', steamid)).not.toBeNull()
  })

  it('clears cookies after failed direct verification without leaking response bodies or keys', async () => {
    configure({ providers: [Steam({ apiKey: 'secret-server-key' })] })
    const first = await start()
    fetchMock.mockResolvedValueOnce(new Response('private-provider-details', { status: 503 }))
    const failure = await callback(first.returnTo, first.binding)
    expect(failure.status).toBe(400)
    expect(await failure.text()).not.toContain('private-provider-details')
    expectCleared(failure)
    expect(await auth.adapter.getUserByAccount('steam', steamid)).toBeNull()
  })

  it('uses configured profile names and avatars without leaking the API key into accounts, hooks, or sessions', async () => {
    const key = 'secret-profile-api-key'
    configure({
      providers: [Steam({ apiKey: key })],
      hooks: {
        onOAuthExchange: async ({ tokens, providerUser }) => {
          expect(JSON.stringify({ tokens, providerUser })).not.toContain(key)
          return { handled: false }
        },
      },
    })
    const transaction = await start()
    expect(transaction.url.href).not.toContain(key)
    fetchMock
      .mockResolvedValueOnce(new Response(steamVerification))
      .mockResolvedValueOnce(
        Response.json({
          response: {
            players: [{ steamid, personaname: 'Steam Player', avatarfull: 'https://avatars.example/player.jpg' }],
          },
        }),
      )
    const response = await callback(transaction.returnTo, transaction.binding)
    const session = await auth.validateSession(sessionToken(response))
    expect(session?.user).toMatchObject({
      name: 'Steam Player',
      image: 'https://avatars.example/player.jpg',
      email: null,
    })
    expect(JSON.stringify(session)).not.toContain(key)
    expect(session?.accounts?.[0]?.accessToken).toBeNull()
  })

  it('supports identity-only hooks, preserves the verified SteamID, and never auto-links by mapped email', async () => {
    const onOAuthExchange = vi.fn<NonNullable<Auth['hooks']['onOAuthExchange']>>(
      async ({ code, codeVerifier, tokens, providerUser, request }) => {
        expect(code).toBe('')
        expect(codeVerifier).toBe('')
        expect(request.url).toContain('openid.mode=id_res')
        expect(tokens).toEqual({})
        expect(providerUser.id).toBe(steamid)
        return { handled: false }
      },
    )
    const mapExternalProfile = vi.fn(async () => ({
      id: 'forged-id',
      name: 'Mapped Player',
      email: 'existing@example.com',
      emailVerified: true,
    }))
    configure({ hooks: { onOAuthExchange, mapExternalProfile } })
    const existing = await auth.adapter.createUser({ email: 'existing@example.com', emailVerified: true })
    const transaction = await start()
    const response = await callback(transaction.returnTo, transaction.binding)
    expect(response.status).toBe(409)
    expect(await auth.adapter.getAccounts(existing.id)).toEqual([])
    expectCleared(response)
    await auth.adapter.deleteUser(existing.id)
    const next = await start()
    expect((await callback(next.returnTo, next.binding)).status).toBe(302)
    const signedIn = await auth.adapter.getUserByAccount('steam', steamid)
    expect(signedIn).toMatchObject({ name: 'Mapped Player', email: null, emailVerified: false })
    expect(onOAuthExchange).toHaveBeenCalledTimes(2)
    expect(mapExternalProfile).toHaveBeenCalledTimes(2)
  })

  it('allows profile mapping and link lifecycle hooks without changing the verified identity', async () => {
    const mapExternalProfile = async () => ({ id: 'forged-id', name: 'Mapped Player' })
    const onBeforeLinkAccount = vi.fn<NonNullable<Auth['hooks']['onBeforeLinkAccount']>>(async ({ method, tokens, providerUser }) => {
      expect(method).toBe('oauth')
      if (method !== 'oauth') throw new Error('Expected OAuth')
      expect(tokens).toEqual({})
      expect(providerUser.id).toBe(steamid)
      return { allow: true }
    })
    const onAfterLinkAccount = vi.fn(async () => {})
    configure({ hooks: { mapExternalProfile, onBeforeLinkAccount, onAfterLinkAccount } })
    const transaction = await start()
    expect((await callback(transaction.returnTo, transaction.binding)).status).toBe(302)
    const user = (await auth.adapter.getUserByAccount('steam', steamid))!
    expect(user.name).toBe('Mapped Player')
    expect(await auth.adapter.getUserByAccount('steam', 'forged-id')).toBeNull()
    expect(onBeforeLinkAccount).toHaveBeenCalledOnce()
    expect(onAfterLinkAccount).toHaveBeenCalledWith(expect.objectContaining({ action: 'link' }))
    const next = await start()
    await callback(next.returnTo, next.binding)
    expect(onAfterLinkAccount).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'update' }))
  })

  it('clears cookies for custom exchange and denied-link responses', async () => {
    configure({ hooks: { onOAuthExchange: async () => ({ handled: true, response: new Response('handled') }) } })
    const first = await start()
    const response = await callback(first.returnTo, first.binding)
    expect(await response.text()).toBe('handled')
    expectCleared(response)
    configure({
      adapter: auth.adapter,
      hooks: { onBeforeLinkAccount: async () => ({ allow: false, response: new Response('denied', { status: 403 }) }) },
    })
    const second = await start()
    const denied = await callback(second.returnTo, second.binding)
    expect(denied.status).toBe(403)
    expectCleared(denied)
    expect(await auth.adapter.getUserByAccount('steam', steamid)).toBeNull()
  })

  it('supports linkOnly, explicit linking and unlinking, while refusing another account owner', async () => {
    configure({ providers: [Steam({ linkOnly: true })] })
    expect((await handler(new Request('https://app.example/api/auth/steam'))).status).toBe(400)
    const user = await auth.adapter.createUser({ email: 'person@example.com', name: 'Person' })
    await linkAccount(auth.adapter, { userId: user.id, provider: 'github', providerAccountId: '123' })
    const token = (await auth.issueSession(user.id)).token
    const transaction = await start('/api/auth/link/steam?redirectTo=/settings', token)
    expect((await callback(transaction.returnTo, `${transaction.binding}; ${SESSION_COOKIE_NAME}=${token}`)).status).toBe(302)
    expect((await auth.adapter.getUserByAccount('steam', steamid))?.id).toBe(user.id)
    expect((await auth.adapter.getAccounts(user.id)).find((account) => account.provider === 'steam')).toMatchObject({
      type: 'openid',
      accessToken: null,
    })
    const other = await auth.adapter.createUser({})
    const otherToken = (await auth.issueSession(other.id)).token
    const conflict = await start('/api/auth/link/steam', otherToken)
    expect((await callback(conflict.returnTo, `${conflict.binding}; ${SESSION_COOKIE_NAME}=${otherToken}`)).status).toBe(409)
    const unlink = await handler(
      new Request('https://app.example/api/auth/unlink/steam', {
        method: 'POST',
        headers: { Origin: 'https://app.example', Cookie: `${SESSION_COOKIE_NAME}=${token}` },
      }),
    )
    expect(unlink.status).toBe(200)
    expect(await auth.adapter.getUserByAccount('steam', steamid)).toBeNull()
    expect(await auth.adapter.getAccounts(user.id)).toHaveLength(1)
  })

  it('ignores cookies that are not part of the sign-in', async () => {
    const victim = await auth.adapter.createUser({})
    const token = (await auth.issueSession(victim.id)).token
    const transaction = await start()
    const response = await callback(
      transaction.returnTo,
      `${transaction.binding}; __gau-linking-token=${token}; __gau-callback-uri=https://evil.example`,
    )
    expect(response.status).toBe(302)
    expect(await auth.adapter.getAccounts(victim.id)).toEqual([])
  })

  it('supports custom base paths and a second Steam ID but never browser-selected callback URLs', async () => {
    auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [
        Steam(),
        Steam({ id: 'steam-community', redirectUri: 'https://app.example/auth/callback/steam-community?tenant=community' }),
        Steam({ id: 'steam-restricted', linkOnly: true }),
      ],
      basePath: '/auth',
      jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' },
    })
    handler = createHandler(auth)
    const transaction = await start('/auth/steam-community')
    expect(transaction.returnTo).toContain('https://app.example/auth/callback/steam-community?tenant=community&state=')
    expect((await callback(transaction.returnTo, transaction.binding)).status).toBe(302)
    expect((await auth.adapter.getUserByAccount('steam-community', steamid))).not.toBeNull()
    expect((await handler(new Request('https://app.example/auth/steam-restricted'))).status).toBe(400)
    const ignored = await start('/auth/steam?callbackUri=https://evil.example')
    expect(ignored.returnTo).toContain('https://app.example/auth/callback/steam?state=')
    configure({
      adapter: auth.adapter,
      basePath: '/auth',
      providers: [Steam({ redirectUri: 'https://app.example/auth/callback/steam?configured=yes' })],
    })
    const configured = await start('/auth/steam')
    expect(configured.returnTo).toContain('?configured=yes&state=')
    expect((await callback(configured.returnTo, configured.binding)).status).toBe(302)
  })

  it.each(['signin', 'link'])(
    'keeps OpenID assertions on the hosted callback and hands only a Gau code to the native app (%s)',
    async (action) => {
      const verifier = 'native-verifier'.padEnd(43, 'a')
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
      const challenge = btoa(String.fromCharCode(...hash))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/, '')
      let transaction: Awaited<ReturnType<typeof start>>
      let existingId: string | undefined
      if (action === 'signin') {
        transaction = await start(`/api/auth/steam?redirectTo=gau%3A%2F%2Foauth%2Fcallback&code_challenge=${challenge}`)
      } else {
        const existing = await auth.adapter.createUser({ name: 'Existing' })
        existingId = existing.id
        const token = (await auth.issueSession(existing.id)).token
        const response = await handler(
          new Request(
            `https://app.example/api/auth/link/steam?redirect=false&redirectTo=gau%3A%2F%2Foauth%2Fcallback&code_challenge=${challenge}`,
            { headers: { Authorization: `Bearer ${token}` } },
          ),
        )
        expect(response.status).toBe(200)
        const handoff = (await response.json()).url
        expect(handoff).toContain('link_code=')
        expect(handoff).not.toContain(token)
        transaction = await start(new URL(handoff).pathname + new URL(handoff).search)
        expect((await handler(new Request(handoff))).status).toBe(401)
      }
      expect(new URL(transaction.returnTo).origin).toBe('https://app.example')
      const mintSession = vi.spyOn(authInternals(auth).kit, 'mintSession')
      const response = await callback(transaction.returnTo, transaction.binding)
      expect(response.status).toBe(200)
      expectCleared(response)
      const html = await response.text()
      const user = (await auth.adapter.getUserByAccount('steam', steamid))!
      if (existingId) {
        // A link keeps the app's session: no code, no exchange grant, no new session.
        expect(user.id).toBe(existingId)
        expect(readPageRedirect(html)).toBe('gau://oauth/callback?linked=steam')
        expect(mintSession).not.toHaveBeenCalled()
        expect(response.headers.getSetCookie().some(cookie => cookie.startsWith(`${SESSION_COOKIE_NAME}=`))).toBe(false)
        return
      }
      const gauCode = /gau:\/\/oauth\/callback\?code=([^"<\s]+)/.exec(html)![1]!
      expect(gauCode).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(gauCode).not.toContain('openid')
      expect(mintSession).not.toHaveBeenCalled()
      const exchange = await handler(
        new Request('https://app.example/api/auth/token', {
          method: 'POST',
          headers: { Origin: 'https://app.example', 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: gauCode, codeVerifier: verifier }),
        }),
      )
      expect(exchange.status).toBe(200)
      const token = (await exchange.json()).token
      expect((await auth.validateSession(token))?.user?.id).toBe(user.id)
      expect(mintSession).toHaveBeenCalledExactlyOnceWith(user)
      const replay = await handler(
        new Request('https://app.example/api/auth/token', {
          method: 'POST',
          headers: { Origin: 'https://app.example', 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: gauCode, codeVerifier: verifier }),
        }),
      )
      expect(replay.status).toBe(400)
      expect((await replay.json()).error.code).toBe('TOKEN_EXPIRED')
      expect(mintSession).toHaveBeenCalledTimes(1)
      expect(await auth.getAccessToken(user.id, 'steam')).toBeNull()
    },
  )
})

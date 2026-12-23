import { describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters'
import { createAuth, createHandler } from '../../../src'
import { SESSION_COOKIE_NAME } from '../../../src/core/cookies'
import {
  confirmLink,
  providerLocation,
  readOAuthCookie,
  readPageLink,
  readPageRedirect,
  setup,
  clearedOAuthCookie,
} from '../../handler'

const origin = 'https://app.example'
const base = `${origin}/api/auth`
const jwt = { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' } as const

function fixture(kind: 'oauth2' | 'oidc' = 'oauth2') {
  const { mockProvider } = setup()
  const provider = {
    ...mockProvider,
    kind,
    getAuthorizationUrl: vi.fn(
      async ({ state }: { state: string }) => new URL(`https://provider.example/authorize?state=${state}`),
    ),
  }
  const other = { ...provider, id: 'other' }
  const adapter = MemoryAdapter()
  const auth = createAuth({ adapter, providers: [provider, other], jwt })
  const handler = createHandler(auth)
  async function start(path = '/mock?redirectTo=/account', session?: string) {
    const response = await handler(new Request(`${base}${path}`, { headers: session ? { Cookie: session } : undefined }))
    expect(response.status).toBe(302)
    const url = new URL(response.headers.get('Location')!)
    const cookie = readOAuthCookie(response)
    const state = url.searchParams.get('state')!
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/)
    return { state, cookie }
  }
  function callback(state: string, cookie?: string, providerId = 'mock', suffix = 'code=valid') {
    return handler(new Request(`${base}/callback/${providerId}?state=${state}&${suffix}`, {
      headers: cookie ? { Cookie: cookie } : undefined,
    }))
  }
  return { adapter, auth, handler, provider, start, callback }
}

describe.each(['oauth2', 'oidc'] as const)('%s sign-in attempt', (kind) => {
  it.each([
    'tampering',
    'state mismatch',
    'malformed state',
    'duplicate state',
    'different provider',
    'expiry',
  ] as const)('rejects %s without exchanging the code or using the requested redirect', async (failure) => {
    const { callback, provider, start } = fixture(kind)
    const { state, cookie } = await start()
    if (failure === 'expiry') vi.useFakeTimers({ now: Date.now() + 601_000, toFake: ['Date'] })
    try {
      const response = await callback(
        failure === 'state mismatch'
          ? state.slice(0, 16) + 'x'.repeat(27)
          : failure === 'malformed state'
            ? `${state}x`
            : state,
        failure === 'tampering' ? cookie.replace(/=./, '=_') : cookie,
        failure === 'different provider' ? 'other' : 'mock',
        failure === 'duplicate state' ? 'state=other&code=valid' : undefined,
      )
      expect(response.status).toBe(403)
      expect(readPageLink(await response.text())).toBe('/')
      expect(response.headers.getSetCookie()).toEqual(
        failure === 'malformed state' || failure === 'duplicate state' ? [] : [clearedOAuthCookie],
      )
      expect(provider.validateCallback).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('finishes an attempt started under a previous signing key', async () => {
    const { adapter, provider, start } = fixture(kind)
    const { state, cookie } = await start()
    const rotated = createHandler(
      createAuth({
        adapter,
        providers: [provider],
        jwt: { ...jwt, secret: [`new-${jwt.secret}`, jwt.secret] },
      }),
    )
    const response = await rotated(
      new Request(`${base}/callback/mock?state=${state}&code=valid`, {
        headers: { Cookie: cookie },
      }),
    )
    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe('/account')
  })

  it('refuses an attempt signed with another secret', async () => {
    const { adapter, provider, start } = fixture(kind)
    const { state, cookie } = await start()
    const other = createHandler(
      createAuth({ adapter, providers: [provider], jwt: { ...jwt, secret: `other-${jwt.secret}` } }),
    )
    const response = await other(
      new Request(`${base}/callback/mock?state=${state}&code=valid`, { headers: { Cookie: cookie } }),
    )
    expect(response.status).toBe(403)
    expect(provider.validateCallback).not.toHaveBeenCalled()
  })

  it('stores nothing on the server', async () => {
    const { adapter, callback, start } = fixture(kind)
    const set = vi.spyOn(adapter.verification, 'set')
    const { state, cookie } = await start()
    expect((await callback(state, cookie)).status).toBe(302)
    expect(set).not.toHaveBeenCalled()
  })

  it.each([
    [0, 1],
    [1, 0],
  ])('lets two tabs finish in either order (%i, then %i)', async (first, second) => {
    const { callback, start } = fixture(kind)
    const tabs = [await start('/mock?redirectTo=/one'), await start('/mock?redirectTo=/two')]
    const jar = new Map(tabs.map((tab) => tab.cookie.split('=', 2) as [string, string]))
    for (const index of [first, second]) {
      const response = await callback(
        tabs[index]!.state,
        [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
      )
      expect(response.status).toBe(302)
      expect(response.headers.get('Location')).toBe(['/one', '/two'][index])
      const cleared = response.headers
        .getSetCookie()
        .filter((value) => value.includes('oauth-transaction-'))
        .map((value) => value.split('=', 1)[0]!)
      expect(cleared).toEqual([tabs[index]!.cookie.split('=', 1)[0]])
      jar.delete(cleared[0]!)
    }
    expect(jar.size).toBe(0)
  })

  it('refuses the cookie of one attempt under the name of another', async () => {
    const { callback, provider, start } = fixture(kind)
    const [first, second] = [await start(), await start()]
    const swapped = `${first.cookie.split('=', 1)[0]}=${second.cookie.split('=', 2)[1]}`
    expect((await callback(first.state, swapped)).status).toBe(403)
    expect(provider.validateCallback).not.toHaveBeenCalled()
  })

  it('clears the browser binding and rejects a callback replay', async () => {
    const { callback, provider, start } = fixture(kind)
    const { state, cookie } = await start()
    const response = await callback(state, cookie)
    expect(response.status).toBe(302)
    expect(response.headers.getSetCookie()).toContainEqual(clearedOAuthCookie)
    expect(response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`))).toMatch(
      /HttpOnly; Secure; SameSite=Lax/,
    )
    expect((await callback(state)).status).toBe(403)
    expect(provider.validateCallback).toHaveBeenCalledOnce()
  })

  it('only uses an authenticated transaction redirect on cancellation', async () => {
    const { callback, provider, start } = fixture(kind)
    const unverified = await start()
    const failed = await callback(
      unverified.state,
      unverified.cookie.replace(/=./, '=_'),
      'mock',
      'error=access_denied',
    )
    expect(failed.status).toBe(403)
    expect(readPageLink(await failed.text())).toBe('/')
    const verified = await start()
    const response = await callback(verified.state, verified.cookie, 'mock', 'error=access_denied')
    expect(response.status).toBe(200)
    expect(readPageRedirect(await response.text())).toBe('/account')
    expect(provider.validateCallback).not.toHaveBeenCalled()
  })

  it.each(['missing', 'different user'] as const)('refuses a link with a %s callback session', async (failure) => {
    const { auth, callback, provider, start } = fixture(kind)
    const user = await auth.adapter.createUser({})
    const differentUser = await auth.adapter.createUser({})
    const session = `${SESSION_COOKIE_NAME}=${(await auth.issueSession(user.id)).token}`
    const { state, cookie } = await start('/link/mock', session)
    const callbackCookie = failure === 'missing'
      ? cookie
      : `${cookie}; ${SESSION_COOKIE_NAME}=${(await auth.issueSession(differentUser.id)).token}`
    const response = await callback(state, callbackCookie)
    expect(response.status).toBe(401)
    expect(await response.text()).toContain('Sign in to the same account again before linking.')
    expect(provider.validateCallback).not.toHaveBeenCalled()
    expect(await auth.adapter.getAccounts(user.id)).toEqual([])
    expect(await auth.adapter.getAccounts(differentUser.id)).toEqual([])
  })
})

it('refuses to expose an authenticated link start cross-origin; a known state does not link a different user', async () => {
  const { auth, handler, provider, start, callback } = fixture()
  const victim = await auth.adapter.createUser({})
  const other = await auth.adapter.createUser({})
  const victimSession = `${SESSION_COOKIE_NAME}=${(await auth.issueSession(victim.id)).token}`
  const otherSession = `${SESSION_COOKIE_NAME}=${(await auth.issueSession(other.id)).token}`
  const refused = await handler(new Request(`${base}/link/mock?redirect=false`, {
    headers: { Cookie: victimSession, Origin: 'https://untrusted.example', 'Sec-Fetch-Site': 'cross-site' },
  }))
  expect(refused.status).toBe(403)
  expect(refused.headers.get('Access-Control-Allow-Origin')).toBeNull()
  expect(refused.headers.get('Location')).toBeNull()
  expect(refused.headers.getSetCookie()).toEqual([])
  expect(provider.getAuthorizationUrl).not.toHaveBeenCalled()

  const { state, cookie } = await start('/link/mock', otherSession)
  expect((await callback(state, victimSession)).status).toBe(403)
  const result = await callback(state, `${cookie}; ${victimSession}`)
  expect(result.status).toBe(401)
  expect(provider.validateCallback).not.toHaveBeenCalled()
  expect(await auth.adapter.getAccounts(victim.id)).toEqual([])
})

it.each(['/mock', '/link/mock'])(
  'blocks cookie-authenticated redirect=false on %s with either cross-site signal',
  async (path) => {
    const { auth, handler, provider } = fixture()
    const user = await auth.adapter.createUser({})
    const cookie = `${SESSION_COOKIE_NAME}=${(await auth.issueSession(user.id)).token}`
    const signals = [{ Origin: 'https://untrusted.example' }, { 'Sec-Fetch-Site': 'cross-site' }] as Record<
      string,
      string
    >[]
    for (const signal of signals) {
      const response = await handler(
        new Request(`${base}${path}?redirect=false`, { headers: { Cookie: cookie, ...signal } }),
      )
      expect(response.status).toBe(403)
      expect(response.headers.getSetCookie()).toEqual([])
    }
    expect(provider.getAuthorizationUrl).not.toHaveBeenCalled()
  },
)

it('requires a configured signing secret for plain OAuth', () => {
  const { mockProvider } = setup()
  for (const secret of [undefined, '']) {
    expect(() => createAuth({ adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret } })).toThrow('Set jwt.secret in createAuth().')
  }
  expect(() => createAuth({ adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret: '  ' } })).toThrow('at least 32 bytes')
})

it('cannot reuse a provider code even if the signed cookie is sent again', async () => {
  const { auth, start, callback, provider } = fixture()
  const { state, cookie } = await start()
  expect((await callback(state, cookie)).status).toBe(302)
  provider.validateCallback.mockRejectedValueOnce(new Error('Authorization code already consumed'))
  const replay = await callback(state, cookie)
  expect(replay.status).toBe(400)
  expect(await replay.text()).toContain('TOKEN_INVALID')
  expect(replay.headers.getSetCookie()).toEqual([clearedOAuthCookie])
  const user = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
  expect(await auth.adapter.getAccounts(user!.id)).toHaveLength(1)
})

it('requires a nonempty trustedOrigins list for cross-site cookies', () => {
  const options = { adapter: MemoryAdapter(), providers: [], cookies: { sameSite: 'none' }, jwt } as const
  const message = "cookies.sameSite: 'none' requires CORS and a nonempty trustedOrigins list."
  expect(() => createAuth({ ...options, providers: [] })).toThrow(message)
  expect(() => createAuth({ ...options, providers: [], cors: false, trustedOrigins: ['https://front.example'] })).toThrow(message)
  expect(() => createAuth({ ...options, providers: [], trustedOrigins: [] })).toThrow(message)
  expect(() => createAuth({ ...options, providers: [], cookies: { sameSite: 'None' as 'none' } })).toThrow(message)
})

it('honors the explicit cookie policy at OAuth start, callback and session issuance', async () => {
  const { mockProvider } = setup()
  const auth = createAuth({
    adapter: MemoryAdapter(),
    providers: [mockProvider], jwt,
    cookies: { sameSite: 'none' },
    trustedOrigins: ['https://front.example'],
  })
  const handler = createHandler(auth)
  const response = await handler(new Request(`${base}/mock`))
  const { state } = mockProvider.getAuthorizationUrl.mock.calls.at(-1)![0]
  expect(response.headers.getSetCookie()[0]).toMatch(/Secure; SameSite=None/)
  const callback = await handler(new Request(`${base}/callback/mock?state=${state}&code=valid`, {
    headers: { Cookie: readOAuthCookie(response) },
  }))
  expect(callback.status).toBe(302)
  expect(callback.headers.getSetCookie()).toHaveLength(3)
  for (const cookie of callback.headers.getSetCookie())
    expect(cookie).toMatch(/Secure; SameSite=None/)
  const user = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
  expect((await auth.issueSession(user!.id)).cookie).toMatch(/Secure; SameSite=None/)
})

it('lets explicitly allowed cross-site origins start a cookie-authenticated link', async () => {
  const { mockProvider } = setup()
  const auth = createAuth({
    adapter: MemoryAdapter(),
    providers: [mockProvider], jwt,
    cookies: { sameSite: 'none' },
    trustedOrigins: ['https://front.example'],
  })
  const handler = createHandler(auth)
  const user = await auth.adapter.createUser({})
  const Cookie = `${SESSION_COOKIE_NAME}=${(await auth.issueSession(user.id)).token}`
  const allowed = await handler(new Request(`${base}/link/mock?redirect=false`, {
    headers: { Cookie, Origin: 'https://front.example', 'Sec-Fetch-Site': 'cross-site' },
  }))
  expect(allowed.status).toBe(200)
  expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://front.example')
  expect((await allowed.json()).url).toMatch(/^https:\/\/provider\.com\//)
  const refused = await handler(new Request(`${base}/link/mock?redirect=false`, {
    headers: { Cookie, Origin: 'https://untrusted.example', 'Sec-Fetch-Site': 'cross-site' },
  }))
  expect(refused.status).toBe(403)
})

it.each(['valid', 'signed out everywhere', 'different browser user'] as const)(
  'checks the user again after a link_code handoff (%s)',
  async (validity) => {
    const { auth, callback, handler, provider } = fixture()
    const user = await auth.adapter.createUser({})
    const token = (await auth.issueSession(user.id)).token
    const store = auth.adapter.verification
    const writes = vi.spyOn(store, 'set')
    const response = await handler(
      new Request(`${base}/link/mock?redirect=false`, {
        headers: { Authorization: `Bearer ${token}`, 'Sec-Fetch-Site': 'cross-site' },
      }),
    )
    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie()).toEqual([])
    const handoff = new URL((await response.json()).url)
    expect(handoff.searchParams.has('link_code')).toBe(true)
    expect(handoff.href).not.toContain(token)
    const page = await handler(new Request(handoff))
    expect(page.status).toBe(200)
    const confirmed = await confirmLink(handler, await page.text(), origin)
    expect(confirmed.status).toBe(200)
    const state = new URL(await providerLocation(confirmed)).searchParams.get('state')!
    const cookie = readOAuthCookie(confirmed)
    const records = writes.mock.calls.filter(([, version]) => version === null).map(([record]) => record)
    expect(records.map((record) => record.id.split(':')[0])).toEqual(['oauth-link'])
    expect(JSON.stringify(writes.mock.calls)).not.toContain(token)
    expect(cookie).not.toContain(token)
    writes.mockRestore()
    if (validity === 'signed out everywhere') {
      await auth.revokeSessions(user.id)
      expect((await callback(state, cookie)).status).toBe(401)
      expect(provider.validateCallback).not.toHaveBeenCalled()
      expect(await auth.adapter.getAccounts(user.id)).toEqual([])
    } else if (validity === 'different browser user') {
      const other = await auth.adapter.createUser({})
      const otherCookie = `${SESSION_COOKIE_NAME}=${(await auth.issueSession(other.id)).token}`
      expect((await callback(state, `${cookie}; ${otherCookie}`)).status).toBe(403)
      expect(provider.validateCallback).not.toHaveBeenCalled()
      expect(await auth.adapter.getAccounts(user.id)).toEqual([])
      expect(await auth.adapter.getAccounts(other.id)).toEqual([])
    } else {
      expect((await callback(state, cookie)).status).toBe(302)
      expect((await auth.adapter.getUserByAccount('mock', 'provider-user-id'))?.id).toBe(user.id)
    }
    expect((await callback(state)).status).toBe(403)
  },
)

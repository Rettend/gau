import type { CreateAuthOptions } from '../../src/core/createAuth'
import type { OAuthProvider } from '../../src/oauth'
import type { RequestEvent } from '@sveltejs/kit'
import { base64url, decodeJwt, decodeProtectedHeader, importPKCS8, SignJWT, UnsecuredJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters/memory'
import { createAuth, createHandler, createWebAuth, getSessionTokenFromRequest, REFRESHED_TOKEN_HEADER } from '../../src'
import { parseCookies } from '../../src/core/cookies'
import { SvelteKitAuth } from '../../src/sveltekit'
import { mockProvider } from '../handler'
import { v1IssuedAt, v1Sessions } from './v1.fixture'

const ORIGIN = 'https://app.test'
const OLD = '__gau-session-token'
const SESSION = '__Host-gau-session'
const EPOCH = '__Host-gau-session-epoch'
const NOW = v1IssuedAt + 24 * 60 * 60

type Algorithm = keyof typeof v1Sessions
const algorithms = ['ES256', 'HS256'] as const
const sources = ['cookie', 'bearer'] as const

async function setup(algorithm: Algorithm = 'HS256', options: Partial<CreateAuthOptions<OAuthProvider[]>> = {}) {
  const auth = createAuth({
    adapter: MemoryAdapter(),
    providers: [mockProvider],
    ...options,
    jwt: { algorithm, secret: v1Sessions[algorithm].secret, ...options.jwt },
    session: { acceptV1: true, ...options.session },
  })
  await auth.adapter.createUser({ id: 'v1-user' })
  return { auth, handler: createHandler(auth) }
}

function headersFor(source: (typeof sources)[number], token: string): Record<string, string> {
  return source === 'cookie' ? { Cookie: `${OLD}=${token}` } : { Authorization: `Bearer ${token}` }
}

function request(path: string, headers: Record<string, string>, method = 'GET') {
  return new Request(`${ORIGIN}/${path}`, { method, headers: { Origin: ORIGIN, ...headers } })
}

const getSession = (handler: (request: Request) => Promise<Response>, headers: Record<string, string>) =>
  handler(request('api/auth/session', headers))

const userId = async (response: Response) => (await response.json()).user?.id ?? null

function setCookies(response: Response) {
  return new Map(
    response.headers.getSetCookie().map((cookie) => {
      const [[name, value]] = [...parseCookies(cookie.split(';', 1)[0])] as [[string, string]]
      return [name, { value, deleted: cookie.includes('Max-Age=0') }]
    }),
  )
}

/** A token in the 1.x format: no key ID, token type or session version. */
async function signV1(
  claims: Record<string, unknown> = {},
  { algorithm = 'HS256' as string, secret = v1Sessions.HS256.secret as string, header = {} } = {},
) {
  const key =
    algorithm === 'ES256'
      ? await importPKCS8(
          `-----BEGIN PRIVATE KEY-----\n${Buffer.from(base64url.decode(secret)).toString('base64')}\n-----END PRIVATE KEY-----`,
          algorithm,
        )
      : new TextEncoder().encode(secret)
  return new SignJWT({ iat: v1IssuedAt, sub: 'v1-user', exp: v1IssuedAt + 604800, ...claims })
    .setProtectedHeader({ alg: algorithm, typ: 'JWT', ...header })
    .sign(key)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW * 1000)
  vi.mocked(mockProvider.getAuthorizationUrl).mockImplementation(
    async ({ state }) => new URL(`https://provider.test/?state=${state}`),
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
})

describe('session.acceptV1 off', () => {
  it.each(algorithms)('rejects a %s 1.x session by default', async (algorithm) => {
    const { auth, handler } = await setup(algorithm, { session: { acceptV1: undefined } })
    const { token } = v1Sessions[algorithm]
    expect(auth.session.acceptV1).toBe(false)
    expect(await auth.validateSession(token)).toBeNull()
    expect(await auth.refreshSession(token)).toBeNull()

    const fromCookie = await getSession(handler, headersFor('cookie', token))
    expect(fromCookie.status).toBe(200)
    expect(await userId(fromCookie)).toBeNull()
    expect(fromCookie.headers.getSetCookie()).toEqual([])

    const fromBearer = await getSession(handler, headersFor('bearer', token))
    expect(fromBearer.status).toBe(401)
    expect(fromBearer.headers.get(REFRESHED_TOKEN_HEADER)).toBeNull()

    const signedOut = await handler(request('api/auth/signout', headersFor('cookie', token), 'POST'))
    expect([...setCookies(signedOut).keys()]).toEqual([SESSION])
  })
})

describe('session.acceptV1', () => {
  describe.each(algorithms)('%s', (algorithm) => {
    const { secret, token } = v1Sessions[algorithm]

    it.each(sources)('accepts and replaces a session from the %s', async (source) => {
      const { auth, handler } = await setup(algorithm)
      const response = await getSession(handler, headersFor(source, token))
      expect(response.status).toBe(200)
      expect(await userId(response)).toBe('v1-user')

      let replacement: string
      if (source === 'cookie') {
        const cookies = setCookies(response)
        expect(cookies.get(OLD)).toEqual({ value: '', deleted: true })
        replacement = cookies.get(SESSION)!.value
        expect(response.headers.get(REFRESHED_TOKEN_HEADER)).toBeNull()
      } else {
        replacement = response.headers.get(REFRESHED_TOKEN_HEADER)!
        expect(response.headers.getSetCookie()).toEqual([])
      }

      expect(decodeProtectedHeader(replacement).kid).toEqual(expect.any(String))
      expect(decodeJwt(replacement)).toMatchObject({
        typ: 'gau:session',
        sub: 'v1-user',
        sessionVersion: 0,
        theme: 'dark',
        iat: NOW,
        exp: NOW + 604800,
      })
      const strict = createAuth({ adapter: auth.adapter, providers: [], jwt: { algorithm, secret } })
      expect((await strict.validateSession(replacement))?.user.id).toBe('v1-user')
    })

    it.each(sources)('replaces a session from the %s through createWebAuth', async (source) => {
      const { auth } = await setup(algorithm)
      const response = await createWebAuth(auth).refresh(
        request('page', headersFor(source, token)),
        () => new Response('ok'),
      )
      const replacement =
        source === 'cookie' ? setCookies(response).get(SESSION)!.value : response.headers.get(REFRESHED_TOKEN_HEADER)!
      expect((await auth.validateSession(replacement))?.session.sessionVersion).toBe(0)
      expect(setCookies(response).get(OLD)?.deleted).toBe(source === 'cookie' ? true : undefined)
    })
  })

  it('works through a framework hook', async () => {
    const { auth } = await setup()
    const event = { request: request('page', headersFor('cookie', v1Sessions.HS256.token)), locals: {} as any }
    const response = await SvelteKitAuth(auth).handle({
      event: event as RequestEvent,
      resolve: () => new Response('ok'),
    })
    expect((await event.locals.getSession()).user?.id).toBe('v1-user')
    expect([...setCookies(response).keys()]).toEqual([SESSION, OLD])
  })

  it('replaces a session whatever the refresh threshold is', async () => {
    const { auth } = await setup()
    const refreshed = await auth.refreshSession(v1Sessions.HS256.token, { threshold: 0.99 })
    expect(refreshed?.source).toBe('token')
    expect(refreshed?.cookies).toEqual([refreshed?.cookie])
  })

  it('keeps a session without expiry that way', async () => {
    const { auth } = await setup()
    const token = await signV1({ exp: undefined })
    const refreshed = await auth.refreshSession(token, { threshold: 0.5 })
    expect(decodeJwt(refreshed!.token).exp).toBeUndefined()
  })

  it('leaves the session in place when refresh is off', async () => {
    const { handler } = await setup('HS256', { session: { refresh: false } })
    const response = await getSession(handler, headersFor('cookie', v1Sessions.HS256.token))
    expect(await userId(response)).toBe('v1-user')
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it.each([
    ['development', { development: true }],
    ['insecure cookies', { cookies: { secure: false } }],
  ])('keeps the new cookie when it has the old name, with %s', async (_, options) => {
    const { auth, handler } = await setup('HS256', options)
    const response = await getSession(handler, headersFor('cookie', v1Sessions.HS256.token))
    expect(await userId(response)).toBe('v1-user')
    expect(response.headers.getSetCookie()).toHaveLength(1)
    const cookie = setCookies(response).get(OLD)!
    expect(cookie.deleted).toBe(false)
    expect((await auth.validateSession(cookie.value))?.user.id).toBe('v1-user')

    const signedOut = await handler(request('api/auth/signout', headersFor('cookie', v1Sessions.HS256.token), 'POST'))
    expect(setCookies(signedOut).get(OLD)?.deleted).toBe(true)
    expect(setCookies(signedOut).has('__gau-session-epoch')).toBe(true)
  })

  it('accepts two simultaneous requests with the same old cookie', async () => {
    const { handler } = await setup()
    const headers = headersFor('cookie', v1Sessions.HS256.token)
    const responses = await Promise.all([getSession(handler, headers), getSession(handler, headers)])
    for (const response of responses) {
      expect(await userId(response)).toBe('v1-user')
      expect(setCookies(response).has(SESSION)).toBe(true)
    }
  })

  it('reads the old cookie only when given the auth configuration', async () => {
    const { auth } = await setup()
    const incoming = request('page', headersFor('cookie', 'token'))
    expect(getSessionTokenFromRequest(incoming)).toEqual({})
    expect(getSessionTokenFromRequest(incoming, auth)).toEqual({ token: 'token', source: 'cookie' })
  })

  it.each(['mock', 'link/mock'])('refuses a cross-site start of %s that carries the old cookie', async (path) => {
    const { handler } = await setup()
    const headers = { ...headersFor('cookie', v1Sessions.HS256.token), 'Sec-Fetch-Site': 'cross-site' }
    expect((await handler(request(`api/auth/${path}?redirect=false`, headers))).status).toBe(403)
  })

  it('accepts a secret that is no longer the current one', async () => {
    for (const algorithm of algorithms) {
      let current = 'b'.repeat(32)
      if (algorithm === 'ES256') {
        const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
        current = base64url.encode(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey)))
      }
      const { auth } = await setup(algorithm, { jwt: { secret: [current, v1Sessions[algorithm].secret] } })
      expect((await auth.validateSession(v1Sessions[algorithm].token))?.user.id).toBe('v1-user')
    }
  })

  it('runs plugin session checks', async () => {
    const verify = vi.fn(() => false)
    const { auth } = await setup('HS256', { plugins: [{ id: 'gate', session: { verify } }] } as any)
    expect(await auth.validateSession(v1Sessions.HS256.token)).toBeNull()
    expect(await auth.refreshSession(v1Sessions.HS256.token)).toBeNull()
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ sub: 'v1-user', theme: 'dark' }), expect.anything())
  })
})

describe('tokens session.acceptV1 rejects', () => {
  async function expectRejected(
    token: string,
    options: Partial<CreateAuthOptions<OAuthProvider[]>> = {},
    algorithm: Algorithm = 'HS256',
  ) {
    const { auth, handler } = await setup(algorithm, options)
    expect(await auth.validateSession(token)).toBeNull()
    expect(await auth.refreshSession(token)).toBeNull()
    for (const source of sources) {
      const response = await getSession(handler, headersFor(source, token))
      expect(response.status).toBe(401)
      expect(response.headers.get(REFRESHED_TOKEN_HEADER)).toBeNull()
      expect(response.headers.getSetCookie()).toEqual([])
    }
  }

  it('accepts the unaltered token these cases start from', async () => {
    const { auth } = await setup()
    expect(await auth.validateSession(await signV1())).not.toBeNull()
    const { auth: es } = await setup('ES256')
    const token = await signV1({}, { algorithm: 'ES256', secret: v1Sessions.ES256.secret })
    expect(await es.validateSession(token)).not.toBeNull()
  })

  it.each([
    ['expired', { exp: NOW - 1 }],
    ['not yet valid', { nbf: NOW + 60 }],
    ['token type', { typ: 'gau:custom' }],
    ['session type', { typ: 'gau:session' }],
    ['session version', { sessionVersion: 0 }],
    ['impersonation', { impersonatedBy: 'admin' }],
    ['no subject', { sub: undefined }],
    ['empty subject', { sub: '' }],
    ['no issue time', { iat: undefined }],
    ['deleted user', { sub: 'deleted' }],
  ])('%s', async (_, claims) => {
    await expectRejected(await signV1(claims))
  })

  it('wrong secret', async () => {
    await expectRejected(await signV1({}, { secret: 'b'.repeat(32) }))
  })

  it('tampered payload', async () => {
    const [header, , signature] = v1Sessions.HS256.token.split('.')
    const payload = base64url.encode(JSON.stringify({ ...decodeJwt(v1Sessions.HS256.token), theme: 'light' }))
    await expectRejected(`${header}.${payload}.${signature}`)
  })

  it.each(['iss', 'aud'] as const)('wrong %s', async (claim) => {
    await expectRejected(await signV1({ [claim]: 'other' }), { jwt: { [claim]: 'expected' } })
    await expectRejected(await signV1(), { jwt: { [claim]: 'expected' } })
  })

  it('wrong algorithm', async () => {
    await expectRejected(await signV1({}, { algorithm: 'HS384', secret: 'b'.repeat(48) }), {
      jwt: { secret: 'b'.repeat(48) },
    })
    await expectRejected(v1Sessions.HS256.token, {}, 'ES256')
    await expectRejected(v1Sessions.ES256.token)
  })

  it('unsigned token', async () => {
    await expectRejected(new UnsecuredJWT({ iat: v1IssuedAt, sub: 'v1-user' }).encode())
  })

  it.each(['other', ''])('key ID %j', async (kid) => {
    await expectRejected(await signV1({}, { header: { kid } }))
  })

  it.each(algorithms)('a token from signJWT, with %s sessions', async (algorithm) => {
    const { auth } = await setup(algorithm)
    await expectRejected(await auth.signJWT({}, { sub: 'v1-user' }), {}, algorithm)
  })

  it('a user whose session version has moved on', async () => {
    const { auth } = await setup()
    await auth.adapter.createUser({ id: 'moved', sessionVersion: 1 })
    const token = await signV1({ sub: 'moved' })
    expect(await auth.validateSession(token)).toBeNull()
    expect(await auth.refreshSession(token)).toBeNull()
  })

  it('a session from before sessions were revoked', async () => {
    const { auth, handler } = await setup()
    const { token } = v1Sessions.HS256
    await auth.revokeSessions('v1-user')
    expect(await auth.validateSession(token)).toBeNull()
    for (const source of sources) expect((await getSession(handler, headersFor(source, token))).status).toBe(401)
  })
})

describe('the old cookie after signing in or out', () => {
  const old = `${OLD}=${v1Sessions.HS256.token}`

  async function expectIgnored(handler: (request: Request) => Promise<Response>, epoch: string) {
    const response = await getSession(handler, { Cookie: `${old}; ${EPOCH}=${epoch}` })
    expect(await userId(response)).toBeNull()
    expect(response.headers.getSetCookie()).toEqual([])
  }

  it.each(['', '?everywhere=true'])('stays unused after signing out%s', async (query) => {
    const { handler } = await setup()
    const response = await handler(request(`api/auth/signout${query}`, { Cookie: old }, 'POST'))
    expect(response.status).toBe(200)
    const cookies = setCookies(response)
    expect(cookies.get(OLD)?.deleted).toBe(true)
    await expectIgnored(handler, cookies.get(EPOCH)!.value)
  })

  it('stays unused after signing in as another user', async () => {
    const { handler } = await setup()
    vi.mocked(mockProvider.validateCallback).mockResolvedValue({
      user: { id: 'other', name: 'Other', email: null, emailVerified: false, avatar: null, raw: {} },
      tokens: { accessToken: 'token' },
    })
    const started = await handler(request('api/auth/mock', {}))
    const state = new URL(started.headers.get('Location')!).searchParams.get('state')
    const binding = started.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';', 1)[0])
      .join('; ')
    const finished = await handler(
      request(`api/auth/callback/mock?code=code&state=${state}`, { Cookie: `${old}; ${binding}` }),
    )
    await expectIgnored(handler, setCookies(finished).get(EPOCH)!.value)
  })

  it.each([
    ['development', { development: true }],
    ['insecure cookies', { cookies: { secure: false } }],
    ['a cookie path', { cookies: { path: '/api' } }],
  ])('stays unused after signing out with %s, where both names are the same', async (_, options) => {
    const { handler } = await setup('HS256', options)
    const signedOut = await handler(request('api/auth/signout', { Cookie: old }, 'POST'))
    const epoch = setCookies(signedOut).get('__gau-session-epoch')!.value
    const response = await getSession(handler, { Cookie: `${old}; __gau-session-epoch=${epoch}` })
    expect(await userId(response)).toBeNull()
  })

  it('stays unused with a 2.0 session from before the cookies were secure', async () => {
    const insecure = await setup('HS256', { cookies: { secure: false } })
    const { token } = await insecure.auth.issueSession('v1-user')
    const { handler } = await setup()
    const response = await getSession(handler, { Cookie: `${OLD}=${token}; ${EPOCH}=epoch` })
    expect(await userId(response)).toBeNull()
  })

  it('stays unused next to an empty session cookie', async () => {
    const { handler } = await setup()
    expect(await userId(await getSession(handler, { Cookie: `${old}; ${SESSION}=` }))).toBeNull()
  })

  it('ignores a replacement that arrives after signing out', async () => {
    const { auth, handler } = await setup()
    const late = await getSession(handler, { Cookie: old })
    const signedOut = await handler(request('api/auth/signout', { Cookie: old }, 'POST'))
    const Cookie = `${SESSION}=${setCookies(late).get(SESSION)!.value}; ${EPOCH}=${setCookies(signedOut).get(EPOCH)!.value}`
    expect(getSessionTokenFromRequest(request('page', { Cookie }), auth)).toEqual({})
  })
})

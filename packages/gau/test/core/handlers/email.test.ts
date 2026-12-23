import type { CreateAuthOptions, SignInContext } from '../../../src'
import type { EmailConfig, EmailTemplateContext } from '../../../src/email'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters/memory'
import { createAuth, createHandler } from '../../../src'
import { SESSION_COOKIE_NAME, parseCookies } from '../../../src/core/cookies'
import { Email, renderEmail } from '../../../src/email'
import { sha256 } from '../../../src/email/crypto'
import { readPageRedirect } from '../../handler'
import { linkAccount } from '../../adapters/accounts'

function setup(config: Partial<EmailConfig> = {}, options: Partial<Omit<CreateAuthOptions<[]>, 'adapter' | 'providers'>> = {}) {
  const messages: EmailTemplateContext[] = []
  const send = vi.fn(async () => {})
  const adapter = MemoryAdapter()
  const auth = createAuth({
    adapter,
    baseURL: 'https://app.example.com',
    ...options,
    providers: [
      Email({
        from: 'app@example.com',
        rateLimit: { total: 100 },
        send,
        render: (context) => {
          messages.push(context)
          return renderEmail(context)
        },
        ...config,
      }),
    ],
    jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes', ...options.jwt },
  })
  const handler = createHandler(auth)
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    handler(
      new Request(`https://app.example.com/api/auth/${path}`, {
        method: 'POST',
        headers: { Origin: 'https://app.example.com', 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    )
  const start = async (
    email = 'person@example.com',
    path = 'email',
    headers: Record<string, string> = {},
    extra = {},
  ) => {
    const response = await post(path, { email, clientChallenge: await sha256('client-proof'), ...extra }, headers)
    const result = await response.json()
    return { response, ...result, code: messages.at(-1)?.code, url: messages.at(-1)?.url }
  }
  const verify = (challenge: { challengeId: string; code: string }, path = 'email', headers = {}) =>
    post(
      path,
      {
        challengeId: challenge.challengeId,
        code: challenge.code,
        verifier: 'client-proof',
      },
      headers,
    )
  return { auth, adapter, handler, send, messages, post, start, verify }
}

afterEach(() => vi.restoreAllMocks())

describe('email authentication', () => {
  it('preserves the hourly send quota when repeat starts are refused', async () => {
    const s = setup({ rateLimit: { total: 2 } })
    expect((await s.start()).response.status).toBe(200)
    for (let i = 0; i < 5; i++) {
      expect((await s.start()).response.status).toBe(429)
    }
    expect((await s.start('another@example.com')).response.status).toBe(200)
    expect(s.send).toHaveBeenCalledTimes(2)
  })

  it('stops writing IP and address limits once the global quota is exhausted', async () => {
    const s = setup({ rateLimit: { total: 1, getClientAddress: () => '192.0.2.1' } })
    expect((await s.start()).response.status).toBe(200)
    const set = vi.spyOn(s.auth.adapter.verification, 'set')
    for (let i = 0; i < 3; i++)
      expect((await s.start(`another${i}@example.com`)).response.status).toBe(429)
    expect(set).not.toHaveBeenCalled()
    expect(s.send).toHaveBeenCalledOnce()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_001)
    expect((await s.start('another0@example.com')).response.status).toBe(200)
  })

  it('requires baseURL at startup outside development, even in code mode', () => {
    expect(() => setup({ mode: 'code' }, { baseURL: undefined })).toThrow(/Set baseURL.*email outside development/)
  })

  it.each(['/api/auth', 'ftp://app.example.com', 'https://u:p@app.example.com', 'https://app.example.com/?q=1', 'https://app.example.com/#x'])(
    'rejects an invalid baseURL at startup (%s)',
    (baseURL) => {
      expect(() => setup({}, { baseURL })).toThrow(/baseURL must be an absolute HTTP\(S\) URL/)
    },
  )

  it('uses the configured origin and prefix for emailed links, regardless of request host', async () => {
    const s = setup({ mode: 'link' }, { baseURL: 'https://app.example.com/prefix/' })
    const request = (origin: string) => new Request('https://spoofed.example/api/auth/email', {
      method: 'POST',
      headers: {
        Host: 'spoofed.example', 'X-Forwarded-Host': 'forwarded.example', 'X-Forwarded-Proto': 'http',
        Origin: origin, 'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: 'person@example.com', clientChallenge: 'a'.repeat(64) }),
    })
    expect((await s.handler(request('https://spoofed.example'))).status).toBe(403)
    const started = await s.handler(request('https://app.example.com'))
    expect(started.status).toBe(200)
    expect(s.messages[0]?.url).toMatch(/^https:\/\/app\.example\.com\/prefix\/api\/auth\/callback\/email\?challengeId=/)
    const cookie = started.headers.getSetCookie()[0].split(';')[0]
    const preview = await s.handler(new Request(s.messages[0]!.url!, { headers: { Cookie: cookie } }))
    expect(preview.status).toBe(200)
    expect(await preview.text()).toContain('action="/prefix/api/auth/callback/email"')
  })

  it('allows deriving the link from a local request URL in explicit development mode', async () => {
    const s = setup({ mode: 'link' }, { baseURL: undefined, development: true })
    const response = await s.handler(new Request('http://localhost:3000/api/auth/email', {
      method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'person@example.com', clientChallenge: 'a'.repeat(64) }),
    }))
    expect(response.status).toBe(200)
    expect(s.messages[0]?.url).toMatch(/^http:\/\/localhost:3000\/api\/auth\/callback\/email\?/)
  })

  it('writes a 400-day session cookie when session.ttl is 0', async () => {
    const s = setup({}, { session: { ttl: 0 } })
    const response = await s.verify(await s.start())
    expect(response.status).toBe(200)
    const cookie = response.headers.getSetCookie().find(value => value.startsWith(`${SESSION_COOKIE_NAME}=`))
    expect(cookie).toContain('Max-Age=34560000;')
  })

  it('sends a code without creating a user, then issues a normal session', async () => {
    const s = setup()
    const challenge = await s.start(' Person@Example.com ')
    expect(challenge.response.status).toBe(200)
    expect(challenge.status).toBe('verification-required')
    expect(await s.auth.adapter.getUserByEmail('person@example.com')).toBeNull()
    const stored = await s.adapter.verification.get(challenge.challengeId)
    expect(stored!.value).not.toContain(challenge.code)
    expect(stored!.value).not.toContain('client-proof')
    const response = await s.verify(challenge)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'authenticated' })
    expect(response.headers.get('set-cookie')).toContain(`${SESSION_COOKIE_NAME}=`)
    const user = await s.auth.adapter.getUserByEmail('person@example.com')
    expect(user?.emailVerified).toBe(true)
    expect(await s.auth.adapter.getAccounts(user!.id)).toMatchObject([{ provider: 'email', type: 'email' }])
  })

  it.each(['code', 'link'] as const)('rejects a %s that expires during atomic redemption', async (mode) => {
    const s = setup({ mode })
    const challenge = await s.start()
    const store = s.auth.adapter.verification
    const set = store.set.bind(store)
    vi.spyOn(store, 'set').mockImplementationOnce(async (record, version) => {
      const saved = await set(record, version)
      vi.spyOn(Date, 'now').mockReturnValue(record.expiresAt)
      return saved
    })
    const response = mode === 'code'
      ? await s.verify(challenge)
      : await s.post('callback/email', Object.fromEntries(new URL(challenge.url).searchParams), {
          Cookie: challenge.response.headers.getSetCookie()[0].split(';')[0],
        })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'EMAIL_VERIFICATION_INVALID' } })
    expect(response.headers.getSetCookie()).toEqual([])
    expect(await s.auth.adapter.getUserByEmail('person@example.com')).toBeNull()
  })

  it('allows only one concurrent redemption', async () => {
    const s = setup()
    const challenge = await s.start()
    const results = await Promise.all(Array.from({ length: 8 }, () => s.verify(challenge)))
    expect(results.filter((r) => r.status === 200)).toHaveLength(1)
    expect((await s.verify(challenge)).status).toBe(400)
  })

  it('enforces the attempt limit under concurrent wrong guesses', async () => {
    const s = setup({ maxAttempts: 3 })
    const challenge = await s.start()
    const wrong = challenge.code === '000000' ? '111111' : '000000'
    await Promise.all(Array.from({ length: 6 }, () => s.verify({ ...challenge, code: wrong })))
    expect((await s.verify(challenge)).status).toBe(400)
    expect(JSON.parse((await s.adapter.verification.get(challenge.challengeId))!.value).attempts).toBe(3)
  })

  it('rejects expired codes and codes from another challenge', async () => {
    const s = setup()
    const challenge = await s.start()
    expect(
      (await s.post('email', { challengeId: challenge.challengeId, code: challenge.code, verifier: 'another-browser' }))
        .status,
    ).toBe(400)
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 601000)
    expect((await s.verify(challenge)).status).toBe(400)
  })

  it('shares sending limits across auth instances and concurrent requests', async () => {
    const s = setup()
    const results = await Promise.all(Array.from({ length: 8 }, () => s.start()))
    expect(results.filter((r) => r.response.status === 200)).toHaveLength(1)
    expect(s.send).toHaveBeenCalledTimes(1)
    const second = createAuth({
      adapter: s.adapter,
      providers: s.auth.providerMap.values().toArray(),
      baseURL: s.auth.baseURL,
      jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' },
    })
    const response = await createHandler(second)(
      new Request('https://app.example.com/api/auth/email', {
        method: 'POST',
        headers: { Origin: 'https://app.example.com', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'person@example.com', clientChallenge: await sha256('proof') }),
      }),
    )
    expect(response.status).toBe(429)
  })

  it('limits sends per trusted client address', async () => {
    const s = setup({ rateLimit: { perIp: 1, getClientAddress: () => '192.0.2.1' } })
    expect((await s.start('one@example.com')).response.status).toBe(200)
    expect((await s.start('two@example.com')).response.status).toBe(429)
  })

  it.each([
    ['2001:db8:1:2::1', '2001:DB8:1:2:ffff::9', 429],
    ['2001:db8:1:2::1', '2001:db8:1:3::1', 200],
    ['::1', '0:0:0:0:5::', 429],
    ['fe80::1%eth0', 'fe80::2%eth0', 429],
    ['::ffff:192.0.2.1', '192.0.2.1', 429],
    ['::ffff:192.0.2.1', '::ffff:192.0.2.2', 200],
    ['192.0.2.1', '192.0.2.2', 200],
  ])('counts %s and then %s per IPv4 address or IPv6 /64', async (first, second, status) => {
    const addresses = [first, second]
    const s = setup({ rateLimit: { perIp: 1, getClientAddress: () => addresses.shift()! } })
    expect((await s.start('one@example.com')).response.status).toBe(200)
    expect((await s.start('two@example.com')).response.status).toBe(status)
  })

  it.each([
    [undefined, 2],
    [5, 3],
  ])('counts sends for the whole app only with a total (%s)', async (total, counters) => {
    const s = setup({ rateLimit: { total, getClientAddress: () => null } })
    const set = vi.spyOn(s.adapter.verification, 'set')
    expect((await s.start()).response.status).toBe(200)
    expect(set.mock.calls.filter(([record]) => record.id.startsWith('limit:'))).toHaveLength(counters)
  })

  it('requires a client address or a total outside development', () => {
    const message = /Set rateLimit\.getClientAddress.*or rateLimit\.total/
    expect(() => setup({ rateLimit: undefined })).toThrow(message)
    expect(() => setup({ rateLimit: { perIp: 5 } })).toThrow(message)
    expect(() => setup({ rateLimit: undefined }, { development: true })).not.toThrow()
  })

  it('rejects addresses with display-name or quoted syntax before sending', async () => {
    const s = setup()
    for (const email of ['x<a@b.co>', 'Name <a@b.co>', '"a"@b.co', 'a@b.co, c@d.co', 'a;b@c.co', 'a@[1.2.3.4]', 'a(c)@b.co', 'a\\b@c.co', 'a:b@c.co']) {
      const { response } = await s.start(email)
      expect(response.status).toBe(400)
    }
    expect(s.send).not.toHaveBeenCalled()
    expect((await s.start('first.last+tag@example.co.uk')).response.status).toBe(200)
  })

  it('rejects cross-origin requests and unsafe redirects before sending', async () => {
    const s = setup()
    const body = { email: 'person@example.com', clientChallenge: await sha256('proof') }
    expect((await s.post('email', body, { Origin: 'https://evil.example' })).status).toBe(403)
    for (const redirectTo of [
      'https://evil.example',
      '//evil.example',
      'javascript:alert(1)',
      '/.//x',
      'https://app.example.com//x',
      '/\\x',
      '/%2F%2Fx',
      '\\\\x',
    ]) {
      const response = await s.post('email', { ...body, redirectTo })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'INVALID_REDIRECT_URL' } })
    }
    expect(s.send).not.toHaveBeenCalled()
  })

  it('signs in to an existing verified user with a magic link by default', async () => {
    const s = setup({ mode: 'link' })
    const user = await s.auth.adapter.createUser({ email: 'person@example.com', emailVerified: true })
    await linkAccount(s.auth.adapter, { userId: user.id, provider: 'google', providerAccountId: 'google-id' })
    const challenge = await s.start()
    const cookie = challenge.response.headers.getSetCookie()[0].split(';')[0]
    const params = Object.fromEntries(new URL(challenge.url).searchParams)
    const response = await s.post('callback/email', params, { Cookie: cookie })
    expect(response.status).toBe(200)
    const sessionCookie = response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`))!
    const session = await s.handler(
      new Request('https://app.example.com/api/auth/session', {
        headers: { Cookie: sessionCookie.split(';')[0] },
      }),
    )
    expect(await session.json()).toMatchObject({ user: { id: user.id } })
    expect((await s.auth.adapter.getUserByAccount('email', 'person@example.com'))?.id).toBe(user.id)
  })

  it.each([
    ['the existing user has not verified the email', false, undefined],
    ['verified-email linking is disabled', true, { byVerifiedEmail: false }],
  ] as const)('refuses email auto-linking when %s', async (_label, emailVerified, linking) => {
    const s = setup({}, { linking })
    const user = await s.auth.adapter.createUser({ email: 'person@example.com', emailVerified })
    const response = await s.verify(await s.start())
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: { code: 'EMAIL_ALREADY_EXISTS', message: 'Sign in to the existing account and link this provider.' },
    })
    expect(await s.auth.adapter.getUserByAccount('email', 'person@example.com')).toBeNull()
    expect(await s.auth.adapter.getUser(user.id)).toMatchObject({ emailVerified })
  })

  it('does not write a user or notify the observer when the email link guard refuses', async () => {
    const before = vi.fn(() => ({ allow: false as const }))
    const after = vi.fn()
    const s = setup({}, { hooks: { onBeforeLinkAccount: before, onAfterLinkAccount: after } })
    const response = await s.verify(await s.start())
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: 'LINKING_NOT_ALLOWED' } })
    const context = {
      request: expect.any(Request), providerId: 'email', method: 'email', userId: expect.any(String),
      isLinking: false, providerUser: expect.objectContaining({ id: 'person@example.com', email: 'person@example.com', emailVerified: true }),
    }
    expect(before).toHaveBeenCalledExactlyOnceWith(context)
    expect(after).not.toHaveBeenCalled()
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(await s.auth.adapter.getUserByEmail('person@example.com')).toBeNull()
    expect(await s.auth.adapter.getUserByAccount('email', 'person@example.com')).toBeNull()
  })

  it('observes a persisted email link and still signs in if the observer fails', async () => {
    const cause = new Error('observer error')
    const onError = vi.fn()
    const after = vi.fn(async () => { throw cause })
    const s = setup({}, { hooks: { onAfterLinkAccount: after, onError } })
    const email = 'person@example.com'
    const user = await s.auth.adapter.createUser({ email, emailVerified: true })
    await linkAccount(s.auth.adapter, { userId: user.id, provider: 'google', providerAccountId: 'google-id' })
    const response = await s.verify(await s.start())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'authenticated' })
    expect(response.headers.get('set-cookie')).toContain(`${SESSION_COOKIE_NAME}=`)
    expect(await s.auth.adapter.getUserByAccount('email', email)).toMatchObject({ id: user.id })
    expect(after).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      method: 'email', action: 'link', userId: user.id,
      account: expect.objectContaining({ userId: user.id, provider: 'email', providerAccountId: email, type: 'email' }),
    }))
    expect(onError).toHaveBeenCalledExactlyOnceWith({
      error: expect.objectContaining({ code: 'AUTH_HOOK_FAILED', cause }), request: expect.any(Request),
    })
  })

  it('binds linking to the original user and purpose, without replacing their session', async () => {
    const s = setup()
    const user = await s.auth.adapter.createUser({ email: 'person@example.com' })
    const other = await s.auth.adapter.createUser({ email: 'other@example.com' })
    const headers = { Authorization: `Bearer ${(await s.auth.issueSession(user.id)).token}` }
    const challenge = await s.start('person@example.com', 'link/email', headers)
    expect((await s.verify(challenge, 'email', headers)).status).toBe(400)
    expect(
      (await s.verify(challenge, 'link/email', { Authorization: `Bearer ${(await s.auth.issueSession(other.id)).token}` }))
        .status,
    ).toBe(401)
    const response = await s.verify(challenge, 'link/email', headers)
    expect(response.status).toBe(200)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect((await s.auth.adapter.getUserByAccount('email', 'person@example.com'))?.id).toBe(user.id)
  })

  it('refuses to link an email owned by another user', async () => {
    const s = setup()
    await s.auth.adapter.createUser({ email: 'person@example.com' })
    const user = await s.auth.adapter.createUser({ email: 'other@example.com' })
    const headers = { Authorization: `Bearer ${(await s.auth.issueSession(user.id)).token}` }
    expect(
      (await s.verify(await s.start('person@example.com', 'link/email', headers), 'link/email', headers)).status,
    ).toBe(409)
  })

  it('does not consume magic links on GET, and requires the original browser on POST', async () => {
    const s = setup({ mode: 'both' })
    const challenge = await s.start()
    const cookie = challenge.response.headers.getSetCookie()[0].split(';')[0]
    const preview = await s.handler(new Request(challenge.url, { headers: { Cookie: cookie } }))
    expect(preview.status).toBe(200)
    expect(await preview.text()).toContain('method="post"')
    expect(preview.headers.get('Referrer-Policy')).toBe('same-origin')
    expect(preview.headers.get('Cache-Control')).toBe('no-store')
    expect(preview.headers.get('Content-Security-Policy')).toContain("form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
    const params = Object.fromEntries(new URL(challenge.url).searchParams)
    expect((await s.post('callback/email', params)).status).toBe(400)
    const response = await s.post('callback/email', params, { Cookie: cookie })
    expect(response.status).toBe(200)
    expect(readPageRedirect(await response.text())).toBe('/')
    expect((await s.verify(challenge)).status).toBe(400)
  })

  it('continues to another trusted origin with a page, because a form post cannot redirect there', async () => {
    const s = setup({ mode: 'link' }, { trustedOrigins: ['https://www.example.com'], cookies: { sameSite: 'strict' } })
    const challenge = await s.start(
      'person@example.com',
      'email',
      {},
      { redirectTo: 'https://www.example.com/dashboard' },
    )
    const setCookie = challenge.response.headers.getSetCookie()[0]
    expect(setCookie).toContain('SameSite=Lax')
    const params = Object.fromEntries(new URL(challenge.url).searchParams)
    const response = await s.post('callback/email', params, { Cookie: setCookie.split(';')[0] })
    expect(response.headers.has('Location')).toBe(false)
    expect(readPageRedirect(await response.text())).toBe('https://www.example.com/dashboard')
    expect(response.headers.getSetCookie()[1]).toMatch(/^__Host-gau-session=[^;].*SameSite=Strict/)
  })

  it('revalidates a previously stored redirect before completing a magic link', async () => {
    const s = setup({ mode: 'both' })
    const challenge = await s.start()
    const cookie = challenge.response.headers.getSetCookie()[0].split(';')[0]
    const store = s.adapter.verification
    const record = (await store.get(challenge.challengeId))!
    const value = JSON.stringify({ ...JSON.parse(record.value), redirectTo: '//evil.example' })
    expect(await store.set({ ...record, value, version: record.version + 1 }, record.version)).toBe(true)
    const params = Object.fromEntries(new URL(challenge.url).searchParams)
    const response = await s.post('callback/email', params, { Cookie: cookie })
    expect(response.status).toBe(200)
    expect(readPageRedirect(await response.text())).toBe('/')
  })

  it('invalidates the link when the code is redeemed', async () => {
    const s = setup({ mode: 'both' })
    const challenge = await s.start()
    const cookie = challenge.response.headers.getSetCookie()[0].split(';')[0]
    expect((await s.verify(challenge)).status).toBe(200)
    expect(
      (await s.post('callback/email', Object.fromEntries(new URL(challenge.url).searchParams), { Cookie: cookie }))
        .status,
    ).toBe(400)
  })

  it('returns a token only after proof-bound code verification in token sessions', async () => {
    const s = setup({ mode: 'both' })
    const challenge = await s.start('person@example.com', 'email', {}, { session: 'token' })
    expect(challenge.url).toBeUndefined()
    const response = await s.verify(challenge)
    const result = await response.json()
    expect(result.token).toBeTypeOf('string')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect((await s.auth.validateSession(result.token))?.user?.email).toBe('person@example.com')
  })

  it('issues a session that ends when an observer signs the user out everywhere', async () => {
    const s = setup(
      { mode: 'code' },
      {
        hooks: {
          async onSignIn({ auth, user }) {
            await auth.revokeSessions(user.id)
          },
        },
      },
    )
    const response = await s.verify(await s.start())
    expect(response.status).toBe(200)
    const token = parseCookies(
      response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`)),
    ).get(SESSION_COOKIE_NAME)!
    expect(token).toBeTruthy()
    expect(await s.auth.validateSession(token)).toBeNull()
  })

  it.each(['link', 'token'] as const)('applies onSignIn cookies in email %s mode', async (mode) => {
    const onSignIn = vi.fn(({ cookies }: SignInContext) => cookies.set('observed', mode))
    const s = setup({ mode: mode === 'link' ? 'link' : 'code' }, { hooks: { onSignIn } })
    const challenge = await s.start('person@example.com', 'email', {}, mode === 'token' ? { session: 'token' } : {})
    const response =
      mode === 'link'
        ? await s.post('callback/email', Object.fromEntries(new URL(challenge.url).searchParams), {
            Cookie: challenge.response.headers.getSetCookie()[0].split(';')[0],
          })
        : await s.verify(challenge)
    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie()).toContainEqual(expect.stringContaining(`observed=${mode}`))
    expect(onSignIn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      method: 'email', providerId: 'email', isLinking: false, isNewUser: true,
    }))
  })

  it('invalidates a challenge when delivery fails without exposing the service error', async () => {
    const s = setup({
      send: async () => {
        throw new Error('secret-service-response')
      },
    })
    const challenge = await s.start()
    expect(challenge.response.status).toBe(502)
    expect(challenge.error).not.toContain('secret-service-response')
  })
})

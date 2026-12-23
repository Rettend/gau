import type { Auth } from '../../../src'
import { authInternals } from '../../../src/core/authInternals'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters'
import { createAuth, createHandler } from '../../../src'
import { SESSION_COOKIE_NAME } from '../../../src/core/cookies'
import { s256 } from '../../../src/core/encoding'
import { ChatGPT } from '../../../src/oauth'
import { clearedOAuthCookie, readOAuthCookie, readPageRedirect } from '../../handler'
import { clientId, oidcFixture } from '../../oauth/oidc.fixture'

describe('ChatGPT web callback', () => {
  let auth: Auth
  let fixture: Awaited<ReturnType<typeof oidcFixture>>
  let handler: ReturnType<typeof createHandler>
  beforeEach(async () => {
    fixture = await oidcFixture()
    vi.stubGlobal('fetch', fixture.fetch)
    configure()
  })
  function configure(strategy: Auth['session']['strategy'] = 'auto', byVerifiedEmail = true, hooks?: Auth['hooks']) {
    auth = createAuth({
      session: { strategy },
      linking: { byVerifiedEmail },
      hooks,
      adapter: MemoryAdapter(),
      providers: [ChatGPT({ clientId })],
      jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' },
      redirectSchemes: ['gau:'],
    })
    handler = createHandler(auth)
  }
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function start(path = '/api/auth/chatgpt?redirectTo=/dashboard', session?: string) {
    const response = await handler(
      new Request(`https://app.example${path}`, {
        headers: session ? { Cookie: `${SESSION_COOKIE_NAME}=${session}` } : undefined,
      }),
    )
    expect(response.status).toBe(302)
    const url = new URL(response.headers.get('location')!)
    const binding = readOAuthCookie(response)
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith(binding))!
    fixture.setTokens({ id_token: await fixture.signIdentity({ nonce: url.searchParams.get('nonce')! }) })
    return { url, cookie, binding }
  }
  const callback = (state: string, cookie: string, suffix = '&code=code') =>
    handler(
      new Request(`https://app.example/api/auth/callback/chatgpt?state=${encodeURIComponent(state)}${suffix}`, {
        headers: { Cookie: cookie },
      }),
    )
  const tokenRequests = () => fixture.fetch.mock.calls.filter(([url]) => url === fixture.metadata.token_endpoint)
  const expectCleared = (response: Response) =>
    expect(response.headers.getSetCookie()).toContainEqual(clearedOAuthCookie)

  it('keeps the attempt in an HttpOnly cookie, verifies identity-only responses, and issues a normal app session', async () => {
    const set = vi.spyOn(auth.adapter.verification, 'set')
    const transaction = await start()
    expect(transaction.cookie).toContain('HttpOnly')
    expect(transaction.cookie).toContain('Secure')
    expect(transaction.cookie).toContain('SameSite=Lax')
    expect(transaction.cookie).toContain('Max-Age=600')
    const response = await callback(
      transaction.url.searchParams.get('state')!,
      transaction.binding,
      '&code=code&redirect=false',
    )
    expect(response.status).toBe(200)
    expectCleared(response)
    const user = await auth.adapter.getUserByEmail('person@example.com')
    const account = (await auth.adapter.getAccounts(user!.id))[0]!
    expect(account.provider).toBe('chatgpt')
    expect(account.providerAccountId).toMatch(/^[a-f0-9]{64}$/)
    for (const field of ['accessToken', 'refreshToken', 'idToken'])
      expect(account[field as keyof typeof account]).toBeNull()
    expect(await auth.getAccessToken(user!.id, 'chatgpt')).toBeNull()
    const sessionCookie = response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`))!
    expect(sessionCookie).toContain('SameSite=Lax')
    expect(
      (
        await auth.validateSession(
          decodeURIComponent(sessionCookie.split(';')[0]!.slice(SESSION_COOKIE_NAME.length + 1)),
        )
      )?.user?.id,
    ).toBe(user!.id)
    const tokenRequest = tokenRequests()[0]![1]!.body as URLSearchParams
    const verifier = tokenRequest.get('code_verifier')!
    expect(await s256(verifier)).toBe(transaction.url.searchParams.get('code_challenge'))
    expect(tokenRequest.get('redirect_uri')).toBe('https://app.example/api/auth/callback/chatgpt')
    expect(set).not.toHaveBeenCalled()
    expect(JSON.stringify(await response.json())).not.toContain('id_token')
  })

  it('takes the attempt out of the browser and relies on the provider to refuse a used code', async () => {
    const transaction = await start()
    const state = transaction.url.searchParams.get('state')!
    const response = await callback(state, transaction.binding)
    expect(response.status).toBe(302)
    expectCleared(response)
    expect((await callback(state, '')).status).toBe(403)
    expect(tokenRequests()).toHaveLength(1)
    fixture.setTokens({ error: 'invalid_grant' }, 400)
    const copied = await callback(state, transaction.binding)
    expect(copied.status).toBe(400)
    expect(copied.headers.getSetCookie().some((cookie) => cookie.startsWith(SESSION_COOKIE_NAME))).toBe(false)
  })

  it.each(['native', 'web-token'])('uses one-use final session exchange after OIDC verification (%s)', async (flow) => {
    const verifier = 'oidc-client-verifier'.padEnd(43, 'a')
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
    const challenge = btoa(String.fromCharCode(...hash)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
    if (flow === 'web-token') configure('token')
    const redirectTo = flow === 'native' ? 'gau://callback' : '/dashboard'
    const transaction = await start(`/api/auth/chatgpt?redirectTo=${encodeURIComponent(redirectTo)}&code_challenge=${challenge}`)
    const mintSession = vi.spyOn(authInternals(auth).kit, 'mintSession')
    const response = await callback(transaction.url.searchParams.get('state')!, `${transaction.binding}; __gau-client-challenge=forged`)
    expect(response.status).toBe(200)
    expectCleared(response)
    expect(mintSession).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie().some(cookie => cookie.startsWith(`${SESSION_COOKIE_NAME}=`))).toBe(false)
    const html = await response.text()
    const destination = new URL(readPageRedirect(html))
    const code = destination.searchParams.get('code')!
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const redeem = () => handler(new Request('https://app.example/api/auth/token', {
      method: 'POST',
      headers: { Origin: 'https://app.example' },
      body: JSON.stringify({ code, codeVerifier: verifier }),
    }))
    const exchange = await redeem()
    expect(exchange.status).toBe(200)
    const user = await auth.adapter.getUserByEmail('person@example.com')
    expect((await auth.validateSession((await exchange.json()).token))?.user?.id).toBe(user!.id)
    expect(mintSession).toHaveBeenCalledExactlyOnceWith(user)
    expect((await redeem()).status).toBe(400)
    expect(mintSession).toHaveBeenCalledTimes(1)
    expect(tokenRequests()).toHaveLength(1)
  })

  it('rejects missing and expired transactions', async () => {
    expect((await callback('state', '')).status).toBe(403)
    const transaction = await start()
    vi.useFakeTimers({ now: Date.now() + 600_000, toFake: ['Date'] })
    const response = await callback(transaction.url.searchParams.get('state')!, transaction.binding)
    vi.useRealTimers()
    expect(response.status).toBe(403)
    expectCleared(response)
    expect(tokenRequests()).toHaveLength(0)
  })

  it('refuses a mismatched state without touching the attempt it does not belong to', async () => {
    const transaction = await start()
    const state = transaction.url.searchParams.get('state')!
    const response = await callback(`${state}.attacker`, transaction.binding)
    expect(response.status).toBe(403)
    expect(response.headers.getSetCookie()).toEqual([])
    expect(tokenRequests()).toHaveLength(0)
    expect((await callback(state, transaction.binding)).status).toBe(302)
  })

  it.each([
    ['&error=access_denied', 200],
    ['', 400],
    ['&code=', 400],
  ] as const)('consumes cancelled or missing-code callbacks (%s)', async (suffix, status) => {
    const transaction = await start()
    const state = transaction.url.searchParams.get('state')!
    const response = await callback(state, transaction.binding, suffix)
    expect(response.status).toBe(status)
    expectCleared(response)
    expect(tokenRequests()).toHaveLength(0)
  })

  it('clears state after failed verification and does not create an account', async () => {
    const transaction = await start()
    fixture.setTokens({ id_token: await fixture.signIdentity({ nonce: 'wrong' }) })
    const response = await callback(transaction.url.searchParams.get('state')!, transaction.binding)
    expect(response.status).toBe(400)
    expectCleared(response)
    expect(await auth.adapter.getUserByEmail('person@example.com')).toBeNull()
  })

  it('clears state on exchange failure without exposing credentials', async () => {
    const transaction = await start()
    fixture.setTokens({ error_description: 'secret-value' }, 401)
    const response = await callback(transaction.url.searchParams.get('state')!, transaction.binding)
    expect(response.status).toBe(400)
    expectCleared(response)
    expect(await response.text()).not.toContain('secret-value')
  })

  it.each([true, false])(
    'never auto-links by email when linking.byVerifiedEmail=%s',
    async (byVerifiedEmail) => {
      configure('auto', byVerifiedEmail)
      const existing = await auth.adapter.createUser({ email: 'person@example.com', emailVerified: true })
      const transaction = await start()
      const response = await callback(transaction.url.searchParams.get('state')!, transaction.binding)
      expect(response.status).toBe(409)
      expect(await auth.adapter.getAccounts(existing.id)).toEqual([])
      expectCleared(response)
    },
  )

  it('links explicitly to the authenticated account and then signs in by subject', async () => {
    const existing = await auth.adapter.createUser({ email: 'person@example.com', emailVerified: true })
    const session = (await auth.issueSession(existing.id)).token
    const transaction = await start('/api/auth/link/chatgpt?redirectTo=/dashboard', session)
    const response = await callback(transaction.url.searchParams.get('state')!, `${transaction.binding}; ${SESSION_COOKIE_NAME}=${session}`)
    expect(response.status).toBe(302)
    expect((await auth.adapter.getAccounts(existing.id))[0]?.provider).toBe('chatgpt')
    const next = await start()
    fixture.setTokens({
      id_token: await fixture.signIdentity({
        nonce: next.url.searchParams.get('nonce')!,
        email: 'changed@example.com',
      }),
    })
    const signIn = await callback(next.url.searchParams.get('state')!, next.binding)
    expect(signIn.status).toBe(302)
    expect(await auth.adapter.getAccounts(existing.id)).toHaveLength(1)
  })

  it('ignores cookies that are not part of the sign-in', async () => {
    const victim = await auth.adapter.createUser({ email: 'victim@example.com' })
    const session = (await auth.issueSession(victim.id)).token
    const transaction = await start()
    const forged = `${transaction.binding}; __gau-linking-token=${session}; __gau-pkce-code-verifier=forged; __gau-callback-uri=https://attacker.example`
    const response = await callback(transaction.url.searchParams.get('state')!, forged)
    expect(response.status).toBe(302)
    expect(await auth.adapter.getAccounts(victim.id)).toEqual([])
    expect((tokenRequests()[0]![1]!.body as URLSearchParams).get('redirect_uri')).toBe(
      'https://app.example/api/auth/callback/chatgpt',
    )
  })

  it('cannot link an identity already owned by another user', async () => {
    const first = await start()
    expect((await callback(first.url.searchParams.get('state')!, first.binding)).status).toBe(302)
    const other = await auth.adapter.createUser({ email: 'other@example.com' })
    const token = (await auth.issueSession(other.id)).token
    const link = await start('/api/auth/link/chatgpt', token)
    const response = await callback(link.url.searchParams.get('state')!, `${link.binding}; ${SESSION_COOKIE_NAME}=${token}`)
    expect(response.status).toBe(409)
    expect(await auth.adapter.getAccounts(other.id)).toEqual([])
    expectCleared(response)
  })

  it('clears state when the application handles the exchange with a custom response', async () => {
    configure('auto', true, {
      onOAuthExchange: async ({ tokens }) => {
        expect(tokens).toEqual({})
        return { handled: true, response: new Response('custom response') }
      },
    })
    const transaction = await start()
    const response = await callback(transaction.url.searchParams.get('state')!, transaction.binding)
    expect(await response.text()).toBe('custom response')
    expectCleared(response)
    expect(await auth.adapter.getUserByEmail('person@example.com')).toBeNull()
  })
})

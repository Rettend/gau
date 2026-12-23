import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters'
import { createAuth } from '../../../src/core/createAuth'
import { SESSION_COOKIE_NAME } from '../../../src/core/cookies'
import { createHandler } from '../../../src/core/handler'
import {
  confirmLink,
  providerLocation,
  readLinkConfirmation,
  readOAuthCookie,
  readPageLink,
  readPageRedirect,
  setup,
  startedOAuthCookie,
} from '../../handler'

const root = 'http://localhost'
const base = `${root}/api/auth`
const challenge = 'a'.repeat(43)

describe('link confirmation page', () => {
  let { auth, mockProvider } = setup()
  let handler = createHandler(auth)

  beforeEach(() => {
    ({ auth, mockProvider } = setup({ redirectSchemes: ['gau:'], allowLoopbackRedirects: true }))
    handler = createHandler(auth)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function mint(user: { id: string }, query = 'redirectTo=/profile') {
    const token = (await auth.issueSession(user.id)).token
    const response = await handler(new Request(`${base}/link/mock?redirect=false&${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    }))
    expect(response.status).toBe(200)
    return (await response.json()).url as string
  }

  async function otherUser(profile: { name?: string, email?: string } = { name: 'Other User', email: 'other@example.com' }) {
    return auth.adapter.createUser(profile)
  }

  function post(html: string, init: { origin?: string | null, site?: string | null, headers?: Record<string, string>, body?: string | URLSearchParams } = {}) {
    const { action, token } = readLinkConfirmation(html)
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', ...init.headers }
    if (init.origin !== null) headers.Origin = init.origin ?? root
    if (init.site !== null) headers['Sec-Fetch-Site'] = init.site ?? 'same-origin'
    return handler(
      new Request(new URL(action, root), {
        method: 'POST',
        headers,
        body: init.body ?? new URLSearchParams({ link_code: token, action: 'continue' }),
      }),
    )
  }

  it('shows the account and does not start the link until it is confirmed', async () => {
    const owner = await otherUser()
    const handoff = await mint(owner)
    mockProvider.getAuthorizationUrl.mockClear()

    // This browser has no session and comes from another site.
    const page = await handler(new Request(handoff, { headers: { 'Sec-Fetch-Site': 'cross-site' } }))
    const html = await page.text()
    expect(page.status).toBe(200)
    expect(page.headers.get('Content-Type')).toContain('text/html')
    expect(page.headers.get('Location')).toBeNull()
    expect(page.headers.getSetCookie()).toEqual([])
    expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
    expect(await auth.adapter.getAccounts(owner.id)).toEqual([])
    expect(html).toContain('Other User')
    expect(html).toContain('other@example.com')
    expect(html).toContain('Link mock?')

    const csp = page.headers.get('Content-Security-Policy')!
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("form-action 'self'")
    expect(page.headers.get('Cache-Control')).toContain('no-store')
    expect(page.headers.get('Referrer-Policy')).toBe('same-origin')

    // Nothing was written until someone presses the button.
    expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
    const confirmed = await confirmLink(handler, html, root)
    expect(confirmed.status).toBe(200)
    expect(await providerLocation(confirmed)).toBe('https://provider.com/auth')
    expect(confirmed.headers.getSetCookie()).toEqual([startedOAuthCookie])
    expect(confirmed.headers.get('Content-Security-Policy')).toContain("form-action 'self'")
    expect(await auth.adapter.getAccounts(owner.id)).toEqual([])

    // The link then completes on the callback as before.
    const { state } = mockProvider.getAuthorizationUrl.mock.calls.at(-1)![0]
    const callback = await handler(new Request(`${base}/callback/mock?code=c&state=${state}`, {
      headers: { Cookie: readOAuthCookie(confirmed) },
    }))
    expect(callback.status).toBe(302)
    expect(callback.headers.get('Location')).toBe('/profile')
    expect((await auth.adapter.getUserByAccount('mock', 'provider-user-id'))?.id).toBe(owner.id)
  })

  it('names the account by its user ID when it has no name or email', async () => {
    const owner = await auth.adapter.createUser({})
    const page = await handler(new Request(await mint(owner)))
    expect(await page.text()).toContain(owner.id)
  })

  it('escapes the account name and email', async () => {
    const owner = await otherUser({ name: '<img src=x onerror=alert(1)>"\'', email: '"><script>alert(2)</script>@x.example' })
    const html = await (await handler(new Request(await mint(owner)))).text()
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<script>alert')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;&quot;&#039;')
    expect(html).toContain('&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;@x.example')
  })

  it('shows the email on its own line with its verification, and the name separately', async () => {
    const spoof = 'Alice Victim (alice@victim.example)'
    const owner = await auth.adapter.createUser({ name: spoof, email: 'other@example.com', emailVerified: false })
    const html = await (await handler(new Request(await mint(owner)))).text()
    expect(html).toContain('<p class="account"><bdi>other@example.com</bdi> (not verified)</p>')
    expect(html).toContain('<p class="name">Name: Alice Victim (alice@victim.example)</p>')
    expect(html).not.toContain('<p class="account">Alice')

    const verified = await auth.adapter.createUser({ name: 'Bob', email: 'bob@example.com', emailVerified: true })
    const verifiedHtml = await (await handler(new Request(await mint(verified)))).text()
    expect(verifiedHtml).toContain('<p class="account"><bdi>bob@example.com</bdi></p>')
  })

  it('never shows a name that imitates an email as the identifier when there is no email', async () => {
    const owner = await auth.adapter.createUser({ name: 'Alice Victim (alice@victim.example)' })
    const html = await (await handler(new Request(await mint(owner)))).text()
    expect(html).toContain(`<p class="account">User ID: ${owner.id}</p>`)
    expect(html).toContain('<p class="name">Name: Alice Victim (alice@victim.example)</p>')
    expect(html).not.toContain('<p class="account">Alice')
  })

  it('keeps the main button unclickable for the first half second', async () => {
    const html = await (await handler(new Request(await mint(await otherUser())))).text()
    expect(html).toMatch(/button\.primary \{[^}]*animation: gau-arm 0\.5s step-end;[^}]*\}/)
    expect(html).toMatch(/@keyframes gau-arm \{ from \{[^}]*pointer-events: none;[^}]*\} \}/)
    expect(html).toMatch(/value="continue" class="primary">/)
    // The CSP still allows only the one hashed script, and the page has no script of its own.
    expect(html).not.toContain('<script')
  })

  it('shows the same page again on reload until the link code is used', async () => {
    const handoff = await mint(await otherUser())
    const html = await (await handler(new Request(handoff))).text()
    expect(await (await handler(new Request(handoff))).text()).toBe(html)
    expect((await post(html)).status).toBe(200)
    expect((await handler(new Request(handoff))).status).toBe(401)
  })

  it('starts one link when the button is pressed twice at once', async () => {
    const html = await (await handler(new Request(await mint(await otherUser())))).text()
    mockProvider.getAuthorizationUrl.mockClear()
    const responses = await Promise.all([post(html), post(html)])
    expect(responses.map((response) => response.status).sort()).toEqual([200, 401])
    expect(mockProvider.getAuthorizationUrl).toHaveBeenCalledOnce()
  })

  it('stores neither the link code nor the app session', async () => {
    const set = vi.spyOn(auth.adapter.verification, 'set')
    const owner = await otherUser()
    const code = new URL(await mint(owner)).searchParams.get('link_code')!
    const [record] = set.mock.calls[0]!
    expect(JSON.stringify(record)).not.toContain(code)
    expect(JSON.parse(record.value)).toEqual({
      provider: 'mock',
      search: expect.stringMatching(/^\?redirectTo=/),
      userId: owner.id,
      sessionVersion: owner.sessionVersion ?? 0,
      sessionExpiresAt: expect.any(Number),
    })
  })

  it.each(['link code', 'started link'])('ends a %s with the app session that asked for it', async (stage) => {
    const owner = await otherUser()
    const { token } = await auth.issueSession(owner.id, { ttl: 60 })
    const minted = await handler(
      new Request(`${base}/link/mock?redirect=false`, { headers: { Authorization: `Bearer ${token}` } }),
    )
    const handoff = (await minted.json()).url as string
    const started =
      stage === 'started link'
        ? await confirmLink(handler, await (await handler(new Request(handoff))).text(), root)
        : null
    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ['Date'] })
    if (started) {
      const { state } = mockProvider.getAuthorizationUrl.mock.calls.at(-1)![0]
      expect(
        (
          await handler(
            new Request(`${base}/callback/mock?code=c&state=${state}`, {
              headers: { Cookie: readOAuthCookie(started) },
            }),
          )
        ).status,
      ).toBe(403)
      expect(mockProvider.validateCallback).not.toHaveBeenCalled()
    } else {
      expect((await handler(new Request(handoff))).status).toBe(401)
    }
    expect(await auth.adapter.getAccounts(owner.id)).toEqual([])
  })

  it.each(['link code', 'started link'])('refuses a pending %s after signing out everywhere', async (stage) => {
    const owner = await otherUser()
    const handoff = await mint(owner)
    const started =
      stage === 'started link'
        ? await confirmLink(handler, await (await handler(new Request(handoff))).text(), root)
        : null
    await auth.revokeSessions(owner.id)
    if (started) {
      const { state } = mockProvider.getAuthorizationUrl.mock.calls.at(-1)![0]
      expect(
        (
          await handler(
            new Request(`${base}/callback/mock?code=c&state=${state}`, {
              headers: { Cookie: readOAuthCookie(started) },
            }),
          )
        ).status,
      ).toBe(401)
      expect(mockProvider.validateCallback).not.toHaveBeenCalled()
    } else {
      expect((await handler(new Request(handoff))).status).toBe(401)
    }
    expect(await auth.adapter.getAccounts(owner.id)).toEqual([])
  })

  it.each([
    ['another site', { origin: 'https://evil.example', site: 'cross-site' }],
    ['another site without a fetch site', { origin: 'https://evil.example', site: null }],
    ['no origin', { origin: null, site: 'cross-site' }],
    ['a same-site origin', { origin: 'https://evil.example', site: 'same-site' }],
    ['an opaque origin', { origin: 'null', site: 'cross-site' }],
    ['an opaque origin without a fetch site', { origin: 'null', site: null }],
    ['an opaque origin claiming the same site', { origin: 'null', site: 'same-origin' }],
    ['the right origin from another site', { origin: root, site: 'cross-site' }],
  ])('refuses a POST from %s and keeps the confirmation usable', async (_, init) => {
    const html = await (await handler(new Request(await mint(await otherUser())))).text()
    mockProvider.getAuthorizationUrl.mockClear()
    const refused = await post(html, init)
    expect(refused.status).toBe(403)
    expect(refused.headers.getSetCookie()).toEqual([])
    expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
    expect((await post(html)).status).toBe(200)
  })

  describe('with a foreign origin in trustedOrigins', () => {
    beforeEach(() => {
      auth = createAuth({ adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret: 'test-auth-secret-at-least-32-bytes' }, trustedOrigins: ['https://evil.example'] })
      handler = createHandler(auth)
    })

    it.each([
      ['a foreign origin without a fetch site', { origin: 'https://evil.example', site: null }],
      ['no origin and no fetch site', { origin: null, site: null }],
      ['no origin with a same-origin fetch site', { origin: null, site: 'same-origin' }],
      ['an opaque origin', { origin: 'null', site: null }],
    ])('refuses a POST from %s and keeps the token usable', async (_, init) => {
      const html = await (await handler(new Request(await mint(await otherUser())))).text()
      mockProvider.getAuthorizationUrl.mockClear()
      const refused = await post(html, init)
      expect(refused.status).toBe(403)
      expect(refused.headers.getSetCookie()).toEqual([])
      expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
      expect((await post(html)).status).toBe(200)
    })

    it('accepts the auth server\'s own origin', async () => {
      const html = await (await handler(new Request(await mint(await otherUser())))).text()
      expect((await confirmLink(handler, html, root)).status).toBe(200)
    })

    it('requires the public base URL origin, not the request origin', async () => {
      auth = createAuth({ adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret: 'test-auth-secret-at-least-32-bytes' }, baseURL: 'https://auth.example.com', trustedOrigins: ['https://evil.example'] })
      handler = createHandler(auth)
      const token = (await auth.issueSession((await otherUser()).id)).token
      const minted = await handler(new Request('https://auth.example.com/api/auth/link/mock?redirect=false', { headers: { Authorization: `Bearer ${token}` } }))
      const html = await (await handler(new Request((await minted.json()).url))).text()
      mockProvider.getAuthorizationUrl.mockClear()
      expect((await post(html, { origin: 'https://evil.example', site: null })).status).toBe(403)
      expect((await post(html, { origin: root, site: null })).status).toBe(403)
      expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
      const response = await confirmLink(handler, html, 'https://auth.example.com')
      expect(response.status).toBe(200)
      expect(await providerLocation(response)).toBe('https://provider.com/auth')
    })
  })

  it('works behind a public base URL', async () => {
    auth = createAuth({ adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret: 'test-auth-secret-at-least-32-bytes' }, baseURL: 'https://auth.example.com' })
    handler = createHandler(auth)
    const owner = await otherUser()
    const token = (await auth.issueSession(owner.id)).token
    const minted = await handler(new Request('https://auth.example.com/api/auth/link/mock?redirect=false', {
      headers: { Authorization: `Bearer ${token}` },
    }))
    const handoff = (await minted.json()).url as string
    expect(handoff).toMatch(/^https:\/\/auth\.example\.com\/api\/auth\/link\/mock\?link_code=/)
    const html = await (await handler(new Request(handoff))).text()
    expect(readLinkConfirmation(html).action).toBe('/api/auth/link/mock')
    const response = await confirmLink(handler, html, 'https://auth.example.com')
    expect(response.status).toBe(200)
    expect(await providerLocation(response)).toBe('https://provider.com/auth')
  })

  it.each(['continue', 'cancel'])('uses a confirmation once (%s)', async (choice) => {
    const html = await (await handler(new Request(await mint(await otherUser())))).text()
    const body = new URLSearchParams({ link_code: readLinkConfirmation(html).token, action: choice })
    expect((await post(html, { body })).status).toBe(200)
    mockProvider.getAuthorizationUrl.mockClear()
    const replay = await post(html, { body })
    expect(replay.status).toBe(401)
    expect(replay.headers.getSetCookie()).toEqual([])
    expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
  })

  it('expires the confirmation after five minutes', async () => {
    const html = await (await handler(new Request(await mint(await otherUser())))).text()
    mockProvider.getAuthorizationUrl.mockClear()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000 + 1)
    const response = await post(html)
    expect(response.status).toBe(401)
    expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
  })

  describe('a form that can no longer be used', () => {
    const browser = { Accept: 'text/html,*/*;q=0.8', 'Sec-Fetch-Mode': 'navigate' }

    async function usedForm() {
      const html = await (await handler(new Request(await mint(await otherUser())))).text()
      expect((await post(html, { headers: browser })).status).toBe(200)
      return html
    }

    it('shows a page after a repeated submit', async () => {
      const response = await post(await usedForm(), { headers: browser })
      expect(response.status).toBe(401)
      expect(response.headers.get('Content-Type')).toContain('text/html')
      expect(await response.text()).toContain('UNAUTHORIZED')
    })

    it('shows a page after the link code expires', async () => {
      const html = await (await handler(new Request(await mint(await otherUser())))).text()
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000 + 1)
      const response = await post(html, { headers: browser })
      expect(response.status).toBe(401)
      expect(response.headers.get('Content-Type')).toContain('text/html')
    })

    it('goes to errorRedirect through a page, because browsers apply form-action to redirects', async () => {
      ;({ auth, mockProvider } = setup({ errorRedirect: '/auth/error' }))
      handler = createHandler(auth)
      const response = await post(await usedForm(), { headers: browser })
      expect(response.status).toBe(200)
      expect(response.headers.get('Location')).toBeNull()
      const html = await response.text()
      expect(readPageRedirect(html)).toContain('/auth/error?code=UNAUTHORIZED')
      expect(readPageLink(html)).toBe(readPageRedirect(html))
    })

    it.each([
      ['bearer', { ...browser, Authorization: 'Bearer token' }],
      ['JSON', { ...browser, 'Content-Type': 'application/json' }],
      ['non-HTML', { Accept: 'application/json' }],
    ])('answers a %s request with JSON', async (_, headers) => {
      ;({ auth, mockProvider } = setup({ errorRedirect: '/auth/error' }))
      handler = createHandler(auth)
      const response = await post(await usedForm(), { headers })
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(await response.json()).toMatchObject({ error: { code: expect.any(String) } })
    })
  })

  it('does not accept a confirmation for another provider or a made-up one', async () => {
    const html = await (await handler(new Request(await mint(await otherUser())))).text()
    const { token } = readLinkConfirmation(html)
    const body = (linkCode: string, action = 'continue') => new URLSearchParams({ link_code: linkCode, action })
    const other = (linkCode: string) =>
      handler(
        new Request(`${base}/link/other`, {
          method: 'POST',
          headers: {
            Origin: root,
            'Sec-Fetch-Site': 'same-origin',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: body(linkCode),
        }),
      )
    expect((await other(token)).status).toBe(401)
    expect((await post(html, { body: body('x'.repeat(43)) })).status).toBe(401)
    expect((await post(html, { body: body('short') })).status).toBe(401)
    expect((await post(html, { body: body('') })).status).toBe(400)
    expect((await post(html, { body: body(token, 'approve') })).status).toBe(400)
    expect((await post(html, { body: '' })).status).toBe(400)
    expect(
      (
        await post(html, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ link_code: token, action: 'continue' }),
        })
      ).status,
    ).toBe(400)
    // None of the refusals used up the real confirmation.
    expect((await post(html)).status).toBe(200)
  })

  it('refuses a browser signed in to a different account, on the page and on the post', async () => {
    const owner = await otherUser()
    const other = await auth.adapter.createUser({ name: 'Browser user' })
    const otherCookie = `${SESSION_COOKIE_NAME}=${(await auth.issueSession(other.id)).token}`

    const refusedPage = await handler(new Request(await mint(owner), { headers: { Cookie: otherCookie } }))
    expect(refusedPage.status).toBe(403)
    expect(refusedPage.headers.getSetCookie()).toEqual([])

    // The browser signs in elsewhere between the page and the button.
    const html = await (await handler(new Request(await mint(owner)))).text()
    mockProvider.getAuthorizationUrl.mockClear()
    const refused = await post(html, { headers: { Cookie: otherCookie } })
    expect(refused.status).toBe(403)
    expect(refused.headers.getSetCookie()).toEqual([])
    expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
    expect(await auth.adapter.getAccounts(owner.id)).toEqual([])
  })

  it('skips the page for a browser signed in to the same account', async () => {
    const owner = await otherUser()
    const cookie = `${SESSION_COOKIE_NAME}=${(await auth.issueSession(owner.id)).token}`
    const response = await handler(new Request(await mint(owner), { headers: { Cookie: cookie } }))
    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe('https://provider.com/auth')
    expect(response.headers.getSetCookie()).toEqual([startedOAuthCookie])
  })

  it('refuses a browser session that may not change sign-in methods, at every step', async () => {
    const plugins = [{ id: 'limits', session: { canChangeLogins: (claims: Readonly<Record<string, unknown>>) => !claims.limited } }]
    auth = createAuth({ adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret: 'test-auth-secret-at-least-32-bytes' }, plugins }) as unknown as typeof auth
    handler = createHandler(auth)
    const owner = await otherUser()
    const limited = { Cookie: `${SESSION_COOKIE_NAME}=${(await auth.issueSession(owner.id, { data: { limited: true } })).token}` }

    expect((await handler(new Request(await mint(owner), { headers: limited }))).status).toBe(403)

    const html = await (await handler(new Request(await mint(owner)))).text()
    expect((await post(html, { headers: limited })).status).toBe(403)

    const started = await post(html)
    expect(started.status).toBe(200)
    const { state } = mockProvider.getAuthorizationUrl.mock.calls.at(-1)![0]
    const callback = await handler(new Request(`${base}/callback/mock?code=c&state=${state}`, {
      headers: { Cookie: `${limited.Cookie}; ${readOAuthCookie(started)}` },
    }))
    expect(callback.status).toBe(403)
    expect(await auth.adapter.getAccounts(owner.id)).toEqual([])
  })

  it('revalidates the app session when the button is pressed', async () => {
    const owner = await otherUser()
    const html = await (await handler(new Request(await mint(owner)))).text()
    mockProvider.getAuthorizationUrl.mockClear()
    await auth.revokeSessions(owner.id)
    const response = await post(html)
    expect(response.status).toBe(401)
    expect(response.headers.getSetCookie()).toEqual([])
    expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
  })

  describe('cancel', () => {
    it('sends the browser back with access_denied and the app state, without starting the link', async () => {
      const owner = await otherUser()
      const html = await (await handler(new Request(await mint(owner, 'redirectTo=/profile%3Fstate%3Dabc')))).text()
      mockProvider.getAuthorizationUrl.mockClear()
      const response = await confirmLink(handler, html, root, 'cancel')
      expect(response.status).toBe(200)
      expect(readPageRedirect(await response.text())).toBe('http://localhost/profile?state=abc&error=access_denied')
      expect(response.headers.getSetCookie()).toEqual([])
      expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
      expect(await auth.adapter.getAccounts(owner.id)).toEqual([])
    })

    it('reports a native cancellation on the app callback with a matching state', async () => {
      const owner = await otherUser()
      const redirectTo = encodeURIComponent('gau://oauth/callback?state=client')
      const html = await (await handler(new Request(await mint(owner, `redirectTo=${redirectTo}&code_challenge=${challenge}`)))).text()
      const response = await confirmLink(handler, html, root, 'cancel')
      expect(readPageRedirect(await response.text())).toBe('gau://oauth/callback?state=client&error=access_denied')
    })

    it('reports a loopback cancellation on a native client', async () => {
      const owner = await otherUser()
      const redirectTo = encodeURIComponent('http://127.0.0.1:4545/callback?state=client')
      const html = await (await handler(new Request(await mint(owner, `redirectTo=${redirectTo}&code_challenge=${challenge}`)))).text()
      const response = await confirmLink(handler, html, root, 'cancel')
      expect(readPageRedirect(await response.text())).toBe('http://127.0.0.1:4545/callback?state=client&error=access_denied')
    })

    it('shows a short page when the app gave no redirect', async () => {
      const html = await (await handler(new Request(await mint(await otherUser(), '')))).text()
      const response = await confirmLink(handler, html, root, 'cancel')
      expect(response.status).toBe(200)
      const page = await response.text()
      expect(page).toContain('Linking cancelled')
      expect(page).not.toContain('data-redirect-url')
    })

    it('still cancels after the app session has ended', async () => {
      const owner = await otherUser()
      const html = await (await handler(new Request(await mint(owner)))).text()
      await auth.revokeSessions(owner.id)
      const response = await confirmLink(handler, html, root, 'cancel')
      expect(readPageRedirect(await response.text())).toBe('http://localhost/profile?error=access_denied')
    })
  })
})

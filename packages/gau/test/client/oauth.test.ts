import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { GauClientError, createAuthClient, getSessionToken, storeSessionToken } from '../../src/client/vanilla'
import { createHandler } from '../../src/core/handler'
import { confirmLink, mockProvider, providerLocation, readPageRedirect, setup } from '../handler'
import { guest as guestSession, signedIn } from './sessions'

vi.mock('esm-env', () => ({ BROWSER: true, DEV: false }))

const baseUrl = 'https://auth.test/api/auth'
const guest = guestSession(['github'])
const account = signedIn('app-user', ['github'])
let proofs: Map<string, string>
let requests: Request[]
let replaceState: ReturnType<typeof vi.fn>
// A router keeps its own entry in history state; cleaning the URL must not drop it.
const routerState = { router: 'entry' }

function storage(values: Map<string, string>) {
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  }
}

beforeEach(() => {
  proofs = new Map()
  requests = []
  const sessionStorage = storage(proofs)
  replaceState = vi.fn()
  vi.stubGlobal('localStorage', storage(new Map()))
  vi.stubGlobal('sessionStorage', sessionStorage)
  vi.stubGlobal('window', {
    location: new URL('https://app.test/'),
    crypto: globalThis.crypto,
    sessionStorage,
    history: { replaceState, state: routerState },
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      requests.push(request)
      if (request.url.endsWith('/token')) return Response.json({ token: 'app-token' })
      if (request.url.endsWith('/session'))
        return Response.json(request.headers.get('Authorization') === 'Bearer app-token' ? account : guest)
      return new Response()
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

function useBackend(useStore: boolean) {
  const { auth } = setup({
    trustedOrigins: ['https://app.test'],
    providers: [useStore ? { ...mockProvider, kind: 'oidc' } : mockProvider],
  })
  mockProvider.getAuthorizationUrl.mockImplementation(async ({ state }) =>
    new URL(`https://provider.test/auth?state=${encodeURIComponent(state)}`))
  const handler = createHandler(auth)
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    request.headers.set('Origin', window.location.origin)
    requests.push(request)
    // Fetch deliberately does not save cookies; bearer requests use credentials: omit.
    return handler(request)
  })
  return { auth, handler }
}

async function completeNavigation(handler: ReturnType<typeof createHandler>, url: string) {
  let start = await handler(new Request(url))
  // A link handoff opened without the account's session asks for confirmation first.
  if (url.includes('link_code='))
    start = await confirmLink(handler, await start.text(), new URL(url).origin)
  expect(start.status).toBe(url.includes('link_code=') ? 200 : 302)
  const state = new URL(await providerLocation(start)).searchParams.get('state')!
  const callback = new URL('/api/auth/callback/mock', url)
  callback.searchParams.set('code', 'provider-code')
  callback.searchParams.set('state', state)
  const response = await handler(new Request(callback, {
    headers: { Cookie: start.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ') },
  }))
  expect(response.status).toBe(200)
  const destination = readPageRedirect(await response.text())
  Object.assign(window, { location: new URL(destination) })
}

it.each([
  ['https://app.test/api/auth', false],
  ['https://app.test/api/auth', true],
  [baseUrl, false],
  [baseUrl, true],
] as const)('completes bearer-only login at %s (OIDC: %s) through the real handlers', async (baseUrl, oidc) => {
  const { handler } = useBackend(oidc)
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  await completeNavigation(handler, await client.signIn('mock', { navigate: false, redirectTo: 'https://app.test/?from=login#section' }))
  const reloaded = createAuthClient({ baseUrl, strategy: 'token' })
  expect(await reloaded.handleRedirectCallback()).toBe(true)
  expect(reloaded.session.user?.name).toBe('Provider User')
  expect(reloaded.sessionLoaded).toBe(true)
  expect(getSessionToken(baseUrl)).toBeTruthy()
  expect(requests.every(request => request.credentials === 'omit')).toBe(true)
  expect(replaceState).toHaveBeenCalledWith(routerState, '', '/?from=login#section')
  expect(proofs.size).toBe(0)
})

it.each([false, true])('links a bearer account without fetch cookies (OIDC: %s)', async (oidc) => {
  const { auth, handler } = useBackend(oidc)
  const user = await auth.adapter.createUser({ name: 'Existing account' })
  const token = (await auth.issueSession(user.id)).token
  storeSessionToken(token, baseUrl)
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  const url = await client.linkAccount('mock', { navigate: false, redirectTo: 'https://app.test/settings' })
  expect(new URL(url).origin).toBe('https://auth.test')
  expect(url).not.toContain(token)
  expect(requests[0]!.credentials).toBe('omit')
  await completeNavigation(handler, url)
  expect(await createAuthClient({ baseUrl, strategy: 'token' }).handleRedirectCallback()).toBe(true)
  expect((await auth.adapter.getUserByAccount('mock', 'provider-user-id'))?.id).toBe(user.id)
  expect((await handler(new Request(url))).status).toBe(401)
})

it.each(['expired', 'malformed'])(
  'rejects %s proof without a token exchange and recovers on refresh',
  async (kind) => {
    const client = createAuthClient({ baseUrl, strategy: 'token' })
    await client.signIn('github')
    const key = `gau:oauth:token:${baseUrl}`
    const proof = JSON.parse(proofs.get(key)!)
    proofs.set(
      key,
      kind === 'malformed' ? '{invalid' : JSON.stringify({ ...proof, expiresAt: Date.now() - 1 }),
    )
    Object.assign(window, { location: new URL('https://app.test/?code=unexpected-code') })
    await expect(client.handleRedirectCallback()).rejects.toMatchObject({ code: 'INVALID_PROOF' })
    expect(client.sessionError).toBeInstanceOf(GauClientError)
    expect(proofs.size).toBe(0)
    expect(requests.some(request => request.url.endsWith('/token'))).toBe(false)
    expect(replaceState).toHaveBeenCalledWith(routerState, '', '/')
    await client.refreshSession()
    expect(client.sessionError).toBeNull()
  },
)

it.each(['code=other-app', 'error=access_denied'])('leaves %s alone when no sign-in is pending', async (param) => {
  storeSessionToken('app-token', baseUrl)
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  Object.assign(window, { location: new URL(`https://app.test/coupon?${param}`) })
  expect(await client.handleRedirectCallback()).toBe(false)
  expect(replaceState).not.toHaveBeenCalled()
  expect(requests).toHaveLength(0)
  expect(client.sessionError).toBeNull()
  expect(getSessionToken(baseUrl)).toBe('app-token')
  expect((await client.refreshSession()).user?.id).toBe('app-user')
})

it('completes a pending sign-in and keeps the other query parameters', async () => {
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  await client.signIn('github')
  Object.assign(window, { location: new URL('https://app.test/welcome?tab=1&code=sign-in-code#top') })
  expect(await client.handleRedirectCallback()).toBe(true)
  expect(replaceState).toHaveBeenCalledExactlyOnceWith(routerState, '', '/welcome?tab=1#top')
  expect(JSON.parse(await requests.find(request => request.url.endsWith('/token'))!.text()))
    .toMatchObject({ code: 'sign-in-code' })
  expect(client.session.user?.id).toBe('app-user')
  expect(proofs.size).toBe(0)
})

it.each([
  ['access_denied', 'OAUTH_CANCELLED'],
  ['TOKEN_INVALID', 'TOKEN_INVALID'],
  ['unknown_failure', 'CLIENT_FLOW_FAILED'],
])('reports a failed sign-in that returns with error=%s', async (failure, code) => {
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  await client.signIn('github')
  Object.assign(window, { location: new URL(`https://app.test/?tab=1&error=${failure}`) })
  const reported = vi.fn()
  client.onSessionError(reported)
  await expect(client.handleRedirectCallback()).rejects.toMatchObject({ code })
  expect(proofs.size).toBe(0)
  expect(replaceState).toHaveBeenCalledExactlyOnceWith(routerState, '', '/?tab=1')
  expect(requests.some(request => request.url.endsWith('/token'))).toBe(false)
  expect(client.sessionError).toMatchObject({ code })
  expect(reported).toHaveBeenLastCalledWith(expect.objectContaining({ code }))
  expect(client.sessionLoaded).toBe(true)
})

it('shows the stored session when the exchange fails', async () => {
  storeSessionToken('app-token', baseUrl)
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  await client.signIn('github')
  Object.assign(window, { location: new URL('https://app.test/?code=used-code') })
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({ error: { code: 'TOKEN_INVALID', message: 'Invalid or expired code' } }, { status: 400 }),
  )
  await expect(client.handleRedirectCallback()).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
  expect(getSessionToken(baseUrl)).toBe('app-token')
  expect(client.sessionLoaded).toBe(true)
  expect(client.session.user?.id).toBe('app-user')
  expect(client.sessionError).toMatchObject({ code: 'TOKEN_INVALID' })
})

it.each(['refresh', 'SSR update', 'signout', 'account change'])('handles a pending OAuth exchange during %s', async (action) => {
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  await client.signIn('github')
  Object.assign(window, { location: new URL('https://app.test/?code=old-code') })
  const pending = Promise.withResolvers<Response>()
  const exchange = vi.fn(() => pending.promise)
  vi.mocked(fetch).mockImplementationOnce(exchange)
  const callback = client.handleRedirectCallback()
  if (action === 'refresh') await client.refreshSession()
  else if (action === 'SSR update') {
    expect(exchange).toHaveBeenCalledWith(`${baseUrl}/token`, expect.anything())
    client.setSession(signedIn('cookie-user', ['github']))
    expect(client.session.user).toBeNull()
    expect(client.sessionLoaded).toBe(false)
  }
  else if (action === 'signout') await client.signOut()
  else await client.applySessionToken('newer-token')
  pending.resolve(Response.json({ token: 'app-token' }))
  const completes = action === 'refresh' || action === 'SSR update'
  expect(await callback).toBe(completes)
  expect(getSessionToken(baseUrl)).toBe(completes ? 'app-token' : action === 'signout' ? null : 'newer-token')
})

it.each(['signout', 'another sign-in'])('ignores an authentic callback that arrives after %s', async (action) => {
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  await client.signIn('github')
  const key = `gau:oauth:token:${baseUrl}`
  const proof = proofs.get(key)!
  if (action === 'signout') {
    await client.signOut()
    expect(proofs.has(key)).toBe(false)
  }
  else {
    await client.applySessionToken('other-token')
  }
  // Even when the proof survived, a callback from before the change must not install its session.
  proofs.set(key, proof)
  Object.assign(window, { location: new URL('https://app.test/?code=late-code') })
  expect(await client.handleRedirectCallback()).toBe(false)
  expect(getSessionToken(baseUrl)).toBe(action === 'signout' ? null : 'other-token')
  expect(client.session.user).toBeNull()
})

it('has no sign-in left to complete after signout', async () => {
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  await client.signIn('github')
  await client.signOut()
  requests.length = 0
  Object.assign(window, { location: new URL('https://app.test/?code=late-code') })
  expect(await client.handleRedirectCallback()).toBe(false)
  expect(replaceState).not.toHaveBeenCalled()
  expect(requests).toHaveLength(0)
  expect(getSessionToken(baseUrl)).toBeNull()
})

it('finishes a link redirect when the session read fails', async () => {
  const client = createAuthClient({ baseUrl })
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ url: 'https://github.test/authorize' }))
  await client.linkAccount('github', { navigate: false })
  Object.assign(window, { location: new URL('https://app.test/settings?linked=github') })
  vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'))
  expect(await client.handleRedirectCallback()).toBe(true)
  expect(client.sessionError).toMatchObject({ code: 'NETWORK_ERROR' })
})

it('claims linked= after a cookie-mode link this client started', async () => {
  const client = createAuthClient({ baseUrl })
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ url: 'https://github.test/authorize' }))
  expect(await client.linkAccount('github')).toBe('https://github.test/authorize')
  expect(proofs.has(`gau:link:cookie:${baseUrl}`)).toBe(true)
  Object.assign(window, { location: new URL('https://app.test/settings?tab=1&linked=github') })
  expect(await client.handleRedirectCallback()).toBe(true)
  expect(replaceState).toHaveBeenCalledExactlyOnceWith(routerState, '', '/settings?tab=1')
  expect(requests.at(-1)!.url).toBe(`${baseUrl}/session`)
  expect(proofs.size).toBe(0)
  // Claimed once: the app's own linked= later is left alone.
  Object.assign(window, { location: new URL('https://app.test/settings?linked=github') })
  expect(await client.handleRedirectCallback()).toBe(false)
})

it.each([
  ['no link was started', undefined],
  ['the link started more than an hour ago', Date.now() - 61 * 60 * 1000],
])('leaves linked= and a pending sign-in alone when %s', async (_name, createdAt) => {
  if (createdAt !== undefined) proofs.set(`gau:link:cookie:${baseUrl}`, JSON.stringify({ provider: 'github', generation: 0, expiresAt: createdAt + 60 * 60 * 1000 }))
  const signIn = createAuthClient({ baseUrl, strategy: 'token' })
  await signIn.signIn('github')
  const client = createAuthClient({ baseUrl })
  requests.length = 0
  Object.assign(window, { location: new URL('https://app.test/promo?linked=newsletter') })
  expect(await client.handleRedirectCallback()).toBe(false)
  expect(replaceState).not.toHaveBeenCalled()
  expect(requests).toHaveLength(0)
  expect(proofs.has(`gau:oauth:token:${baseUrl}`)).toBe(true)
})

it('forgets the pending link when starting it fails', async () => {
  const client = createAuthClient({ baseUrl })
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: { code: 'UNAUTHORIZED', message: 'No session' } }, { status: 401 }))
  await expect(client.linkAccount('github')).rejects.toBeInstanceOf(GauClientError)
  expect(proofs.has(`gau:link:cookie:${baseUrl}`)).toBe(false)
})

it('rejects empty token responses instead of storing them', async () => {
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  await client.signIn('github')
  Object.assign(window, { location: new URL('https://app.test/?code=code') })
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token: '' }))
  await expect(client.handleRedirectCallback()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  expect(getSessionToken(baseUrl)).toBeNull()
})

it('resolves a split-origin token callback against the app and awaits router replacement', async () => {
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  const url = new URL(await client.signIn('github', { redirectTo: '/settings', navigate: false }))
  expect(url.searchParams.get('redirectTo')).toBe('https://app.test/settings')
  expect(url.searchParams.get('code_challenge')).toMatch(/^[a-zA-Z0-9_-]{43}$/)
  Object.assign(window, { location: new URL('https://app.test/settings?code=login') })
  const pending = Promise.withResolvers<void>()
  const replaceUrl = vi.fn(() => pending.promise)
  const callback = client.handleRedirectCallback(replaceUrl)
  await vi.waitFor(() => expect(replaceUrl).toHaveBeenCalledWith('/settings'))
  expect(requests.map(request => request.url)).toEqual([`${baseUrl}/token`])
  pending.resolve()
  expect(await callback).toBe(true)
  expect(client.session.user?.id).toBe('app-user')
})

async function returnWithCode() {
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  await client.signIn('github', { navigate: false })
  Object.assign(window, { location: new URL('https://app.test/?code=login') })
  return client
}

it.each([
  ['the network fails', () => Promise.reject(new TypeError('offline'))],
  ['the server fails', async () => new Response(null, { status: 503 })],
])('keeps the code when %s, so a reload can finish', async (_name, respond) => {
  const client = await returnWithCode()
  vi.mocked(fetch).mockImplementationOnce(respond)
  await expect(client.handleRedirectCallback()).rejects.toBeInstanceOf(GauClientError)
  expect(replaceState).not.toHaveBeenCalled()
  const reloaded = createAuthClient({ baseUrl, strategy: 'token' })
  expect(await reloaded.handleRedirectCallback()).toBe(true)
  expect(replaceState).toHaveBeenCalledExactlyOnceWith(routerState, '', '/')
  expect(getSessionToken(baseUrl)).toBe('app-token')
  expect(proofs.size).toBe(0)
})

it('drops the code and verifier when the server refuses the exchange', async () => {
  const client = await returnWithCode()
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: { code: 'UNAUTHORIZED', message: 'Refused' } }, { status: 401 }))
  await expect(client.handleRedirectCallback()).rejects.toMatchObject({ status: 401 })
  expect(replaceState).toHaveBeenCalledExactlyOnceWith(routerState, '', '/')
  expect(proofs.size).toBe(0)
})

it.each(['sign-out', 'a new sign-in'])('removes a kept code on %s', async (action) => {
  const client = await returnWithCode()
  vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'))
  await expect(client.handleRedirectCallback()).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
  if (action === 'sign-out') await client.signOut()
  else await client.signIn('github', { navigate: false })
  expect(replaceState).toHaveBeenCalledExactlyOnceWith(routerState, '', '/')
})

it('exchanges a code once when two calls overlap', async () => {
  const client = await returnWithCode()
  expect(await Promise.all([client.handleRedirectCallback(), client.handleRedirectCallback()])).toEqual([true, true])
  expect(requests.filter(request => request.url.endsWith('/token'))).toHaveLength(1)
})

it('leaves it to the server to decide that a code has expired', async () => {
  const client = await returnWithCode()
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60 * 1000)
  expect(await client.handleRedirectCallback()).toBe(true)
  now.mockRestore()
})

it('does not claim a callback or cancel an attempt belonging to a different scope', async () => {
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  await client.signIn('github', { navigate: false })
  Object.assign(window, { location: new URL('https://app.test/?code=login') })
  for (const other of [
    createAuthClient({ baseUrl }),
    createAuthClient({ baseUrl: 'https://auth.test/other', strategy: 'token' }),
    createAuthClient({ baseUrl: 'https://other.test/api/auth', strategy: 'token' }),
  ]) {
    expect(await other.handleRedirectCallback()).toBe(false)
    await other.signOut()
  }
  expect(await client.handleRedirectCallback()).toBe(true)
  expect(client.session.user?.id).toBe('app-user')
})

it('does not leave a sign-in verifier or claim unrelated codes when a bearer link fails', async () => {
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  storeSessionToken('app-token', baseUrl)
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: { code: 'UNAUTHORIZED', message: 'No session' } }, { status: 401 }))
  await expect(client.linkAccount('github')).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  expect(proofs.size).toBe(0)
  Object.assign(window, { location: new URL('https://app.test/?code=unrelated') })
  expect(await client.handleRedirectCallback()).toBe(false)
  expect(replaceState).not.toHaveBeenCalled()
})

it.each(['sign-out', 'account switch'])('invalidates an email proof and ignores late verification after %s', async (action) => {
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({
    status: 'verification-required', challengeId: 'email-proof', expiresAt: Date.now() + 60000, retryAfter: 10,
  }))
  const { challengeId } = await client.signIn('email', { email: 'user@example.com' })
  const verify = { challengeId, code: '123456' }
  const pending = Promise.withResolvers<Response>()
  vi.mocked(fetch).mockImplementationOnce(() => pending.promise)
  const completion = client.signIn('email', verify)
  if (action === 'sign-out') await client.signOut()
  else await client.applySessionToken('app-token')
  pending.resolve(Response.json({ status: 'authenticated', token: 'stale-token' }))
  await expect(completion).rejects.toMatchObject({ code: 'INVALID_PROOF' })
  const reloaded = createAuthClient({ baseUrl, strategy: 'token' })
  vi.mocked(fetch).mockClear()
  await expect(reloaded.signIn('email', verify)).rejects.toMatchObject({ code: 'INVALID_PROOF' })
  expect(fetch).not.toHaveBeenCalled()
  expect(getSessionToken(baseUrl)).toBe(action === 'sign-out' ? null : 'app-token')
})

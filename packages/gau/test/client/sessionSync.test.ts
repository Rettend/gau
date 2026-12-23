import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import * as token from '../../src/client/token'
import { createAuthClient } from '../../src/client/vanilla'
import * as tauriHelpers from '../../src/runtimes/tauri/flows'
import * as tauriRuntime from '../../src/runtimes/tauri'
import { guest as guestSession, signedIn } from './sessions'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('seeds a client without a request and shares server updates with subscribers', () => {
  const session = signedIn('alice')
  const client = createAuthClient({ baseUrl: '/api/auth', session })
  expect(client.sessionLoaded).toBe(true)
  expect(client.session).toBe(session)
  const listener = vi.fn()
  const stop = client.onSessionChange(listener)
  const next = guestSession()
  client.setSession(next)
  expect(listener).toHaveBeenCalledWith(next)
  stop()
  client.setSession(session)
  expect(listener).toHaveBeenCalledTimes(1)
})

it('does not overwrite a new server session with an older in-flight response', async () => {
  let resolve!: (response: Response) => void
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise<Response>((done) => {
          resolve = done
        }),
    ),
  )
  const client = createAuthClient({ baseUrl: '/api/auth' })
  const pending = client.refreshSession()
  const next = signedIn('bob')
  client.setSession(next)
  resolve(Response.json(signedIn('alice')))
  expect(await pending).toBe(next)
  expect(client.session).toBe(next)
})

it('applies a Tauri deep-link exchange that finishes after an expired refresh and an SSR update', async () => {
  const baseUrl = 'https://auth.test/api/auth'
  const expiredToken = 'expired-token'
  const freshToken = 'fresh-token'
  const hydrated = signedIn('hydrated', ['github'])
  const guest = guestSession(['github'])
  const fresh = signedIn('fresh', ['github'])
  let sessionToken: string | null = expiredToken
  vi.spyOn(token, 'getSessionToken').mockImplementation(() => sessionToken)
  vi.spyOn(token, 'storeSessionToken').mockImplementation((value) => {
    sessionToken = value
  })
  vi.spyOn(token, 'clearSessionToken').mockImplementation(() => {
    sessionToken = null
  })

  const pendingExchange = Promise.withResolvers<Response>()
  const requests: Request[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      requests.push(request)
      if (request.url.endsWith('/token')) return pendingExchange.promise
      const authorization = request.headers.get('Authorization')
      if (authorization === `Bearer ${expiredToken}`)
        return Response.json({ error: { code: 'SESSION_INVALID', message: 'Invalid session' } }, { status: 401 })
      if (authorization === `Bearer ${freshToken}`) return Response.json(fresh)
      return Response.json(guest)
    }),
  )

  const storage = new Map([[`gau-signin-attempt:token:${baseUrl}`, JSON.stringify({
    verifier: 'verifier',
    destination: 'gau://oauth/callback',
    state: 'attempt-state',
    expiresAt: Date.now() + 60_000,
    generation: token.getSessionGeneration(token.sessionScope(baseUrl)),
  })]])
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  vi.spyOn(tauriRuntime, 'isTauri').mockReturnValue(true)
  let listener!: (url: string) => Promise<void>
  vi.spyOn(tauriHelpers, 'setupTauriListener').mockImplementation(async (handler) => {
    listener = handler
    return () => {}
  })

  const client = createAuthClient({ baseUrl, session: hydrated, strategy: 'token' })
  expect(client.session.user).toBeNull()
  expect(client.sessionLoaded).toBe(false)
  const changes = vi.fn()
  client.onSessionChange(changes)
  await client.startTauriBridge()
  const exchange = listener('gau://oauth/callback?state=attempt-state&code=fresh-code')
  await vi.waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]!.url).toBe(`${baseUrl}/token`)

  expect(await client.refreshSession()).toEqual(guest)
  expect(sessionToken).toBeNull()
  expect(client.session).toEqual(guest)

  client.setSession(hydrated)
  expect(client.session).toEqual(guest)
  pendingExchange.resolve(Response.json({ token: freshToken }))
  await exchange

  expect(sessionToken).toBe(freshToken)
  expect(client.session).toEqual(fresh)
  expect(client.sessionError).toBeNull()
  expect(requests).toHaveLength(4)
  expect(requests[1]!.headers.get('Authorization')).toBe(`Bearer ${expiredToken}`)
  expect(requests[2]!.headers.get('Authorization')).toBeNull()
  expect(requests[3]!.headers.get('Authorization')).toBe(`Bearer ${freshToken}`)
  expect(changes).toHaveBeenCalledTimes(2)
  expect(changes).toHaveBeenLastCalledWith(fresh)
  expect(storage.has(`gau-signin-attempt:token:${baseUrl}`)).toBe(false)
})

describe('other tabs', () => {
  function storageEvent(key: string | null) {
    return Object.assign(new Event('storage'), { key })
  }

  function setupTabs() {
    const window = new EventTarget()
    vi.stubGlobal('window', window)
    let sessionToken: string | null = null
    vi.spyOn(token, 'getSessionToken').mockImplementation(() => sessionToken)
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get('Authorization')
      return Response.json(authorization === 'Bearer x-token'
        ? signedIn('x')
        : guestSession())
    })
    vi.stubGlobal('fetch', fetch)
    const client = createAuthClient({
      baseUrl: '/api/auth',
      strategy: 'token',
    })
    return { window, client, fetch, signIn: (value: string | null) => { sessionToken = value } }
  }

  it('follows a sign-in from another tab while the session is watched', async () => {
    const { window, client, fetch, signIn } = setupTabs()
    const changes = vi.fn()
    const stop = client.onSessionChange(changes)
    signIn('x-token')
    window.dispatchEvent(storageEvent(token.sessionTokenKey('/api/auth')))
    await vi.waitFor(() => expect(client.session.user?.id).toBe('x'))
    expect(changes).toHaveBeenLastCalledWith(client.session)

    signIn(null)
    window.dispatchEvent(storageEvent(`${token.SESSION_GENERATION_KEY}:token:/api/auth`))
    await vi.waitFor(() => expect(client.session.user).toBeNull())
    window.dispatchEvent(storageEvent(null))
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
    stop()
  })

  it('ignores other storage keys', async () => {
    const { window, client, fetch } = setupTabs()
    client.onSessionChange(() => {})
    window.dispatchEvent(storageEvent('theme'))
    await Promise.resolve()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('stops listening when the last session listener leaves', async () => {
    const { window, client, fetch, signIn } = setupTabs()
    const add = vi.spyOn(window, 'addEventListener')
    const stopFirst = client.onSessionChange(() => {})
    const stopSecond = client.onSessionChange(() => {})
    expect(add).toHaveBeenCalledTimes(1)
    stopFirst()
    stopFirst()
    signIn('x-token')
    window.dispatchEvent(storageEvent(token.sessionTokenKey('/api/auth')))
    await vi.waitFor(() => expect(client.session.user?.id).toBe('x'))
    stopSecond()
    window.dispatchEvent(storageEvent(token.sessionTokenKey('/api/auth')))
    await Promise.resolve()
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

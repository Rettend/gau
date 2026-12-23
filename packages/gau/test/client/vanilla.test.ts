import type { MockInstance } from 'vite-plus/test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { requestAuth } from '../../src/client/shared/request'
import * as token from '../../src/client/token'
import { ErrorCodes, GauClientError, createAuthClient } from '../../src/client/vanilla'
import * as tauriHelpers from '../../src/runtimes/tauri/flows'
import * as tauriRuntime from '../../src/runtimes/tauri'
import { guest as guestSession, signedIn } from './sessions'

describe('vanilla client', () => {
  const baseUrl = 'http://api.test/api/auth'

  let sessionToken: string | null
  let fetchSpy: MockInstance

  const mockGetSessionToken = vi.fn(() => sessionToken)
  const mockStoreSessionToken = vi.fn((t: string) => {
    sessionToken = t
  })
  const mockClearSessionToken = vi.fn(() => {
    sessionToken = null
  })
  const mockHandleRefreshedToken = vi.fn()

  const makeJsonResponse = (data: any, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
    new Response(JSON.stringify(data), { headers })

  const sessionPayload = (id: string) => signedIn(id)
  const guestPayload = guestSession(['github'])
  const rejectedSession = () => Response.json({
    error: { code: ErrorCodes.SESSION_INVALID, message: 'Invalid session' },
  }, { status: 401 })
  const authHeaders = (headers?: Record<string, string>) => new Headers({ Accept: 'application/json', ...headers })

  beforeEach(() => {
    sessionToken = null
    mockGetSessionToken.mockClear()
    mockStoreSessionToken.mockClear()
    mockClearSessionToken.mockClear()
    mockHandleRefreshedToken.mockClear()
    fetchSpy = vi.spyOn(globalThis, 'fetch')
    vi.spyOn(token, 'getSessionToken').mockImplementation(mockGetSessionToken)
    vi.spyOn(token, 'storeSessionToken').mockImplementation(mockStoreSessionToken)
    vi.spyOn(token, 'clearSessionToken').mockImplementation(mockClearSessionToken)
    vi.spyOn(token, 'handleRefreshedToken').mockImplementation(mockHandleRefreshedToken)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('refreshSession: no token -> sends cookies and returns the JSON session', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(sessionPayload('u1')))

    const client = createAuthClient({ baseUrl })
    const s = await client.refreshSession()
    expect(s).toEqual(sessionPayload('u1'))

    expect(fetchSpy).toHaveBeenCalledWith(
      `${baseUrl}/session`,
      { credentials: 'include', headers: authHeaders() },
    )
  })

  it('refreshSession: with token -> sends Authorization header', async () => {
    sessionToken = 'tok-123'
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(sessionPayload('u2')))

    const client = createAuthClient({ strategy: 'token', baseUrl })
    const s = await client.refreshSession()
    expect(s).toEqual(sessionPayload('u2'))

    expect(fetchSpy).toHaveBeenCalledWith(`${baseUrl}/session`, {
      credentials: 'omit',
      headers: authHeaders({ Authorization: 'Bearer tok-123' }),
    })
  })

  it('refreshSession rejects a non-JSON fallback rather than reporting a successful anonymous session', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('OK', { headers: { 'content-type': 'text/plain' } }))

    const client = createAuthClient({ baseUrl })
    await expect(client.refreshSession()).rejects.toMatchObject({ code: 'INVALID_RESPONSE', status: 200 })
  })

  it('refreshSession updates internal state and notifies listeners', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(sessionPayload('u3')))

    const client = createAuthClient({ baseUrl })
    const listener = vi.fn()
    const off = client.onSessionChange(listener)

    const s = await client.refreshSession()
    expect(s).toEqual(sessionPayload('u3'))
    expect(listener).toHaveBeenCalledWith(sessionPayload('u3'))

    off()

    fetchSpy.mockResolvedValueOnce(makeJsonResponse(sessionPayload('u4')))
    await client.refreshSession()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  async function loadTokenClient(userId: string) {
    const client = createAuthClient({ strategy: 'token', baseUrl })
    fetchSpy.mockResolvedValueOnce(Response.json(sessionPayload(userId)))
    await client.refreshSession()
    fetchSpy.mockClear()
    return client
  }

  it('ignores a conflicting server session without interrupting an active token refresh', async () => {
    sessionToken = 'saved-token'
    const client = await loadTokenClient('token-user')
    const listener = vi.fn()
    client.onSessionChange(listener)
    const pending = Promise.withResolvers<Response>()
    fetchSpy.mockReturnValueOnce(pending.promise)
    const refresh = client.refreshSession()

    client.setSession(sessionPayload('cookie-user'))
    expect(client.session.user?.id).toBe('token-user')
    expect(listener).not.toHaveBeenCalled()

    const refreshed = { ...sessionPayload('token-user'), providers: ['github'] }
    pending.resolve(Response.json(refreshed))
    await expect(refresh).resolves.toEqual(refreshed)
    expect(listener).toHaveBeenCalledExactlyOnceWith(refreshed)
  })

  describe('rejected sessions', () => {
    it('retries anonymously after an expired bearer token and publishes the guest session and providers', async () => {
      sessionToken = 'expired-token'
      const client = createAuthClient({ strategy: 'token', baseUrl })
      const listener = vi.fn()
      const errors = vi.fn()
      client.onSessionChange(listener)
      client.onSessionError(errors)
      fetchSpy.mockResolvedValueOnce(new Response('private error', { status: 500 }))
      await expect(client.refreshSession()).rejects.toBeInstanceOf(GauClientError)
      expect(client.sessionLoaded).toBe(false)
      expect(client.sessionError).not.toBeNull()
      fetchSpy.mockClear()
      fetchSpy.mockResolvedValueOnce(rejectedSession()).mockResolvedValueOnce(Response.json(guestPayload))

      await expect(client.refreshSession()).resolves.toEqual(guestPayload)

      expect(fetchSpy).toHaveBeenNthCalledWith(1, `${baseUrl}/session`, {
        credentials: 'omit',
        headers: authHeaders({ Authorization: 'Bearer expired-token' }),
      })
      expect(fetchSpy).toHaveBeenNthCalledWith(2, `${baseUrl}/session`, { credentials: 'omit', headers: authHeaders() })
      expect(fetchSpy).toHaveBeenCalledTimes(2)
      expect(sessionToken).toBeNull()
      expect(mockClearSessionToken).toHaveBeenCalledTimes(1)
      expect(mockStoreSessionToken).not.toHaveBeenCalled()
      expect(client.session).toEqual(guestPayload)
      expect(client.sessionLoaded).toBe(true)
      expect(client.sessionError).toBeNull()
      expect(listener).toHaveBeenCalledExactlyOnceWith(guestPayload)
      expect(errors).toHaveBeenLastCalledWith(null)
    })

    it.each([null, ''])('accepts a cookie session rejection without clearing stored token %s', async (savedToken) => {
      sessionToken = savedToken
      const guest = guestSession()
      fetchSpy.mockResolvedValueOnce(rejectedSession()).mockResolvedValueOnce(Response.json(guest))
      const client = createAuthClient({ baseUrl })

      await expect(client.refreshSession()).resolves.toEqual(guest)

      expect(fetchSpy).toHaveBeenNthCalledWith(1, `${baseUrl}/session`, { credentials: 'include', headers: authHeaders() })
      expect(fetchSpy).toHaveBeenNthCalledWith(2, `${baseUrl}/session`, { credentials: 'omit', headers: authHeaders() })
      expect(mockClearSessionToken).not.toHaveBeenCalled()
      expect(sessionToken).toBe(savedToken)
      expect(client.session).toEqual(guest)
      expect(client.sessionLoaded).toBe(true)
      expect(client.sessionError).toBeNull()
    })

    it.each([
      ['signed-in session', sessionPayload('private-account')],
      ['user without session', { ...guestPayload, user: { id: 'private-account' } }],
      ['session without user', { ...guestPayload, session: { sub: 'private-account' } }],
      ['missing user', { session: null, accounts: null, providers: [] }],
      ['missing session', { user: null, accounts: null, providers: [] }],
      ['missing providers', { user: null, session: null, accounts: null }],
      ['null providers', { ...guestPayload, providers: null }],
      ['non-array providers', { ...guestPayload, providers: 'github' }],
      ['non-string provider', { ...guestPayload, providers: ['github', 123] }],
      ['linked accounts', { ...guestPayload, accounts: [{ provider: 'github', providerAccountId: 'private-account' }] }],
      ['invalid accounts', { ...guestPayload, accounts: {} }],
      ['invalid account entries', { ...guestPayload, accounts: ['private-account'] }],
      ['generic backend error', { error: 'private backend error', code: 'UNAUTHORIZED' }],
      ['null JSON', null],
      ['array JSON', []],
    ])('rejects a 401 with %s without changing credentials or session', async (_name, body) => {
      sessionToken = 'saved-token'
      const client = await loadTokenClient('current')
      fetchSpy.mockResolvedValueOnce(Response.json(body, { status: 401 }))
      const listener = vi.fn()
      client.onSessionChange(listener)

      await expect(client.refreshSession()).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 401 })

      expect(sessionToken).toBe('saved-token')
      expect(mockClearSessionToken).not.toHaveBeenCalled()
      expect(client.session).toEqual(sessionPayload('current'))
      expect(client.sessionLoaded).toBe(true)
      expect(listener).not.toHaveBeenCalled()
      expect(String(client.sessionError)).not.toContain('private')
    })

    it.each([
      ['non-JSON', () => new Response(JSON.stringify(guestPayload), { status: 401, headers: { 'Content-Type': 'text/plain' } })],
      ['malformed JSON', () => new Response('{private', { status: 401, headers: { 'Content-Type': 'application/json' } })],
    ])('rejects a %s 401 without clearing the token', async (_name, response) => {
      sessionToken = 'saved-token'
      const client = await loadTokenClient('current')
      fetchSpy.mockResolvedValueOnce(response())
      await expect(client.refreshSession()).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 401 })
      expect(sessionToken).toBe('saved-token')
      expect(mockClearSessionToken).not.toHaveBeenCalled()
      expect(client.session).toEqual(sessionPayload('current'))
      expect(String(client.sessionError)).not.toContain('private')
    })

    it.each([403, 500])('does not treat a guest response with HTTP %s as expiration', async (status) => {
      sessionToken = 'saved-token'
      const client = await loadTokenClient('current')
      fetchSpy.mockResolvedValueOnce(Response.json(guestPayload, { status }))
      await expect(client.refreshSession()).rejects.toMatchObject({ code: 'HTTP_ERROR', status })
      expect(sessionToken).toBe('saved-token')
      expect(mockClearSessionToken).not.toHaveBeenCalled()
      expect(client.session).toEqual(sessionPayload('current'))
    })

    it('preserves credentials and session after a network failure', async () => {
      sessionToken = 'saved-token'
      const client = await loadTokenClient('current')
      fetchSpy.mockRejectedValueOnce(new Error('private network error'))
      await expect(client.refreshSession()).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
      expect(sessionToken).toBe('saved-token')
      expect(mockClearSessionToken).not.toHaveBeenCalled()
      expect(client.session).toEqual(sessionPayload('current'))
      expect(String(client.sessionError)).not.toContain('private')
    })

    it('keeps the generic token JSON request strict even for a signed-out 401', async () => {
      fetchSpy.mockResolvedValueOnce(rejectedSession())
      await expect(requestAuth(`${baseUrl}/token`, {})).rejects.toMatchObject({ code: 'SESSION_INVALID', status: 401 })
      expect(mockClearSessionToken).not.toHaveBeenCalled()
    })

    it.each([
      {},
      { user: {} },
      { user: { id: 1 } },
      { user: null },
      { ...guestPayload, linkProviders: undefined },
      { ...guestPayload, session: { sub: 'user' } },
      { ...sessionPayload('user'), session: null },
      { ...sessionPayload('user'), accounts: null },
      [],
      'ok',
    ])('rejects a response that is not a session: %j', async (body) => {
      fetchSpy.mockResolvedValueOnce(Response.json(body))
      const current = sessionPayload('current')
      const client = createAuthClient({ baseUrl, session: current })
      await expect(client.refreshSession()).rejects.toMatchObject({ code: 'INVALID_SESSION' })
      expect(client.session).toBe(current)
    })

    it('does not clear credentials or publish a session if the anonymous retry fails', async () => {
      sessionToken = 'saved-token'
      const client = await loadTokenClient('current')
      const current = client.session
      fetchSpy.mockResolvedValueOnce(rejectedSession()).mockResolvedValueOnce(Response.json(sessionPayload('wrong')))
      await expect(client.refreshSession()).rejects.toMatchObject({ code: 'INVALID_SESSION', status: 200 })
      expect(sessionToken).toBe('saved-token')
      expect(client.session).toBe(current)
    })

    it.each(['new token', 'same token'])('ignores an old 401 after applying %s', async (action) => {
      sessionToken = 'old-token'
      const pending = Promise.withResolvers<Response>()
      const client = await loadTokenClient('old')
      fetchSpy.mockReturnValueOnce(pending.promise)
      const oldRefresh = client.refreshSession()
      const next = sessionPayload('new')
      fetchSpy.mockResolvedValueOnce(makeJsonResponse(next))
      await client.applySessionToken(action === 'same token' ? 'old-token' : 'new-token')
      const listener = vi.fn()
      const errors = vi.fn()
      client.onSessionChange(listener)
      client.onSessionError(errors)
      pending.resolve(rejectedSession())

      await expect(oldRefresh).resolves.toBe(client.session)

      expect(sessionToken).toBe(action === 'new token' ? 'new-token' : 'old-token')
      expect(mockClearSessionToken).not.toHaveBeenCalled()
      expect(client.session).toEqual(next)
      expect(client.sessionError).toBeNull()
      expect(listener).not.toHaveBeenCalled()
      expect(errors).not.toHaveBeenCalled()
    })

    it.each(['signed in', 'signed out'])('keeps the latest concurrent refresh when it resolves %s first', async (latest) => {
      sessionToken = 'saved-token'
      const pending = Promise.withResolvers<Response>()
      fetchSpy.mockReturnValueOnce(pending.promise)
      const client = createAuthClient({ strategy: 'token', baseUrl })
      const listener = vi.fn()
      client.onSessionChange(listener)
      const oldRefresh = client.refreshSession()
      const next = latest === 'signed in' ? sessionPayload('new') : { ...guestPayload, providers: ['google'] }
      if (latest === 'signed out') fetchSpy.mockResolvedValueOnce(rejectedSession())
      fetchSpy.mockResolvedValueOnce(Response.json(next))
      await client.refreshSession()
      pending.resolve(latest === 'signed in' ? rejectedSession() : makeJsonResponse(sessionPayload('old')))

      await expect(oldRefresh).resolves.toBe(client.session)

      expect(client.session).toEqual(next)
      expect(sessionToken).toBe(latest === 'signed in' ? 'saved-token' : null)
      expect(mockClearSessionToken).toHaveBeenCalledTimes(latest === 'signed in' ? 0 : 1)
      expect(listener).toHaveBeenCalledExactlyOnceWith(next)
    })

    it('ignores an earlier 401 while the latest refresh is still pending', async () => {
      sessionToken = 'saved-token'
      const first = Promise.withResolvers<Response>()
      const latest = Promise.withResolvers<Response>()
      const client = await loadTokenClient('current')
      fetchSpy.mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise)
      const listener = vi.fn()
      client.onSessionChange(listener)
      const oldRefresh = client.refreshSession()
      const latestRefresh = client.refreshSession()
      first.resolve(rejectedSession())

      await expect(oldRefresh).resolves.toEqual(sessionPayload('current'))

      expect(sessionToken).toBe('saved-token')
      expect(mockClearSessionToken).not.toHaveBeenCalled()
      expect(listener).not.toHaveBeenCalled()
      fetchSpy.mockResolvedValueOnce(Response.json(guestPayload))
      latest.resolve(rejectedSession())
      await expect(latestRefresh).resolves.toEqual(guestPayload)
      expect(sessionToken).toBeNull()
      expect(mockClearSessionToken).toHaveBeenCalledTimes(1)
      expect(listener).toHaveBeenCalledExactlyOnceWith(guestPayload)
    })

    it('ignores an old 401 immediately after signout begins', async () => {
      sessionToken = 'old-token'
      const pending = Promise.withResolvers<Response>()
      const signout = Promise.withResolvers<Response>()
      const client = await loadTokenClient('old')
      fetchSpy.mockReturnValueOnce(pending.promise).mockReturnValueOnce(signout.promise)
      const oldRefresh = client.refreshSession()
      const signingOut = client.signOut()
      const listener = vi.fn()
      client.onSessionChange(listener)
      pending.resolve(rejectedSession())

      await expect(oldRefresh).resolves.toBe(client.session)

      expect(sessionToken).toBeNull()
      expect(mockClearSessionToken).toHaveBeenCalledTimes(1)
      expect(client.session.user).toBeNull()
      expect(client.session.providers).toEqual([])
      expect(listener).not.toHaveBeenCalled()
      fetchSpy.mockResolvedValueOnce(makeJsonResponse(guestPayload))
      signout.resolve(new Response())
      await signingOut
      expect(client.session).toEqual(guestPayload)
    })

    it.each(['rejected session', 'successful session', 'HTTP error', 'network error'])(
      'reads again with a token stored during an old %s and ignores the old result',
      async (responseKind) => {
        sessionToken = 'old-token'
        const client = createAuthClient({ strategy: 'token', baseUrl })
        const listener = vi.fn()
        const errors = vi.fn()
        client.onSessionChange(listener)
        client.onSessionError(errors)
        const pending = Promise.withResolvers<Response>()
        fetchSpy
          .mockReturnValueOnce(pending.promise)
          .mockResolvedValueOnce(makeJsonResponse(sessionPayload('new-account')))
        const refresh = client.refreshSession()
        sessionToken = 'new-token'
        if (responseKind === 'network error') pending.reject(new Error('private network error'))
        else pending.resolve(responseKind === 'rejected session'
          ? rejectedSession()
          : responseKind === 'successful session'
            ? makeJsonResponse(sessionPayload('old-account'))
            : new Response('private backend error', { status: 500 }))

        await expect(refresh).resolves.toEqual(sessionPayload('new-account'))
        expect(fetchSpy).toHaveBeenCalledTimes(2)
        expect(fetchSpy).toHaveBeenLastCalledWith(`${baseUrl}/session`, {
          credentials: 'omit',
          headers: authHeaders({ Authorization: 'Bearer new-token' }),
        })
        expect(sessionToken).toBe('new-token')
        expect(mockClearSessionToken).not.toHaveBeenCalled()
        expect(client.sessionLoaded).toBe(true)
        expect(listener).toHaveBeenCalledExactlyOnceWith(sessionPayload('new-account'))
        expect(errors).toHaveBeenCalledExactlyOnceWith(null)
      },
    )

    it('uses the last read when the token changes during every read', async () => {
      sessionToken = 'token-0'
      let reads = 0
      fetchSpy.mockImplementation(async () => {
        sessionToken = `token-${++reads}`
        return makeJsonResponse(sessionPayload(`read-${reads}`))
      })
      const client = createAuthClient({ strategy: 'token', baseUrl })

      await expect(client.refreshSession()).resolves.toEqual(sessionPayload('read-3'))
      expect(fetchSpy).toHaveBeenCalledTimes(3)
      expect(client.session).toEqual(sessionPayload('read-3'))
    })

    it('does not clear a token stored while its rejected predecessor was being read', async () => {
      sessionToken = 'token-0'
      let reads = 0
      fetchSpy.mockImplementation(async (_input, init) => {
        reads++
        if (new Headers(init?.headers).has('Authorization')) {
          sessionToken = `token-${reads}`
          return rejectedSession()
        }
        return Response.json(guestPayload)
      })
      const client = createAuthClient({ strategy: 'token', baseUrl })

      await expect(client.refreshSession()).resolves.toEqual(guestPayload)
      expect(fetchSpy).toHaveBeenCalledTimes(4)
      expect(mockClearSessionToken).not.toHaveBeenCalled()
      expect(sessionToken).toBe('token-3')
    })
  })

  it('signIn returns provider URL with query params', async () => {
    const client = createAuthClient({ baseUrl })
    const url = await client.signIn('github', { redirectTo: 'http://app.test/cb' })
    expect(url).toBe(`${baseUrl}/github?redirectTo=http%3A%2F%2Fapp.test%2Fcb`)
  })

  it('signIn without redirect leaves URL untouched', async () => {
    const client = createAuthClient({ baseUrl })
    const url = await client.signIn('github')
    expect(url).toBe(`${baseUrl}/github`)
  })

  it('signIn returns the browser URL whether or not it is asked to navigate', async () => {
    const location = { href: 'https://app.test/current' }
    vi.stubGlobal('window', { location })
    const client = createAuthClient({ baseUrl })
    expect(await client.signIn('github', { navigate: false })).toBe(`${baseUrl}/github`)
    expect(location.href).toBe('https://app.test/current')
    expect(await client.signIn('github')).toBe(`${baseUrl}/github`)
    expect(location.href).toBe(`${baseUrl}/github`)
  })

  it('linkAccount rejects a redirect to a page instead of navigating to it', async () => {
    sessionToken = 't'
    const page = new Response('<html></html>', { headers: { 'content-type': 'text/html' } })
    Object.defineProperties(page, { redirected: { value: true }, url: { value: 'https://proxy.test/login' } })
    fetchSpy.mockResolvedValueOnce(page)

    const client = createAuthClient({ strategy: 'token', baseUrl })
    await expect(client.linkAccount('github', { redirectTo: 'http://app/cb' })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  })

  it('recovers from a signed-out 401 that also carries the signed-out session', async () => {
    sessionToken = 'old-token'
    const error = { code: ErrorCodes.SESSION_INVALID, message: 'Invalid session' }
    fetchSpy
      .mockResolvedValueOnce(Response.json({ ...guestPayload, error }, { status: 401 }))
      .mockResolvedValueOnce(Response.json(guestPayload))
    const client = createAuthClient({ baseUrl, strategy: 'token' })
    await expect(client.refreshSession()).resolves.toEqual(guestPayload)
    expect(sessionToken).toBeNull()
  })

  it('notifies every listener and finishes signing out when a listener throws', async () => {
    const error = new Error('listener failed')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const client = createAuthClient({ baseUrl, session: sessionPayload('u1') })
    const fail = () => { throw error }
    client.onSessionChange(fail)
    client.onSessionError(fail)
    const sessions = vi.fn()
    const errors = vi.fn()
    client.onSessionChange(sessions)
    client.onSessionError(errors)
    fetchSpy.mockResolvedValueOnce(new Response()).mockResolvedValueOnce(Response.json(guestPayload))
    await client.signOut()
    expect(fetchSpy).toHaveBeenNthCalledWith(1, `${baseUrl}/signout`, expect.objectContaining({ method: 'POST' }))
    expect(client.session).toEqual(guestPayload)
    expect(sessions).toHaveBeenLastCalledWith(guestPayload)
    expect(errors).toHaveBeenLastCalledWith(null)
    expect(log).toHaveBeenCalledWith('Client listener failed', error)
  })

  it('keeps the provider lists but offers nothing to link after signing out', async () => {
    const lists = { providers: ['github'], linkProviders: ['email'] }
    const client = createAuthClient({ baseUrl, session: { ...sessionPayload('u1'), ...lists } })
    fetchSpy.mockRejectedValue(new TypeError('offline'))
    await expect(client.signOut()).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
    expect(client.session).toEqual({ user: null, session: null, accounts: null, ...lists, linkProviders: [] })
  })

  it('linkAccount: uses JSON url when present', async () => {
    sessionToken = 't'
    fetchSpy.mockResolvedValueOnce(Response.json({ url: 'https://from-json' }))

    const client = createAuthClient({ strategy: 'token', baseUrl })
    const url = await client.linkAccount('google', { redirectTo: 'http://app/cb' })
    expect(url).toBe('https://from-json')
  })

  it('linkAccount: rejects an invalid response instead of navigating to the auth endpoint', async () => {
    sessionToken = null
    fetchSpy.mockResolvedValueOnce(new Response('not JSON'))

    const client = createAuthClient({ baseUrl })
    await expect(client.linkAccount('discord')).rejects.toMatchObject({
      code: 'INVALID_RESPONSE', status: 200,
    })
    expect(fetchSpy).toHaveBeenCalledWith(
      `${baseUrl}/link/discord?redirect=false`,
      { credentials: 'include', headers: authHeaders() },
    )
  })

  it('unlinkAccount: resolves on 200 and refreshes session', async () => {
    fetchSpy
      .mockResolvedValueOnce({ ok: true }) // POST unlink
      .mockResolvedValueOnce(makeJsonResponse(sessionPayload('u5'))) // refreshSession

    const client = createAuthClient({ baseUrl })
    const listener = vi.fn()
    client.onSessionChange(listener)
    await expect(client.unlinkAccount('github')).resolves.toBeUndefined()
    expect(fetchSpy).toHaveBeenNthCalledWith(1, `${baseUrl}/unlink/github`, {
      method: 'POST', credentials: 'include', headers: authHeaders(),
    })
    expect(fetchSpy).toHaveBeenNthCalledWith(2, `${baseUrl}/session`, { credentials: 'include', headers: authHeaders() })
    expect(listener).toHaveBeenCalledWith(sessionPayload('u5'))
  })

  it('unlinkAccount: surfaces the server error and does not refresh after failing', async () => {
    fetchSpy.mockResolvedValueOnce(Response.json({
      error: { code: ErrorCodes.CANNOT_UNLINK_LAST_LOGIN, message: 'Keep at least one sign-in method.' },
    }, { status: 400 }))
    const client = createAuthClient({ baseUrl })
    const failed = client.unlinkAccount('github')
    await expect(failed).rejects.toBeInstanceOf(GauClientError)
    await expect(failed).rejects.toMatchObject({
      code: 'CANNOT_UNLINK_LAST_LOGIN', status: 400, message: 'Keep at least one sign-in method.',
    })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('signOut: sends Authorization before clearing token, then refreshes session', async () => {
    sessionToken = 'to-clear'
    fetchSpy
      .mockResolvedValueOnce({ ok: true }) // POST signout
      .mockResolvedValueOnce(makeJsonResponse(guestSession())) // refreshSession

    const client = createAuthClient({ strategy: 'token', baseUrl })
    const listener = vi.fn()
    client.onSessionChange(listener)
    await client.signOut()
    expect(sessionToken).toBeNull()
    expect(fetchSpy).toHaveBeenNthCalledWith(1, `${baseUrl}/signout`, {
      method: 'POST',
      credentials: 'omit',
      headers: authHeaders({ Authorization: 'Bearer to-clear' }),
    })
    expect(fetchSpy).toHaveBeenNthCalledWith(2, `${baseUrl}/session`, { credentials: 'omit', headers: authHeaders() })
    expect(listener).toHaveBeenCalledWith(guestSession())
  })

  it('signIn uses Tauri helper when environment is Tauri', async () => {
    const isTauriSpy = vi.spyOn(tauriRuntime, 'isTauri').mockReturnValue(true)
    const nativeUrl = `${baseUrl}/github?code_challenge=proof`
    const signInWithTauriSpy = vi.spyOn(tauriHelpers, 'signInWithTauri').mockResolvedValue(nativeUrl)

    const client = createAuthClient({ baseUrl, scheme: 'myapp' })
    const url = await client.signIn('github', { redirectTo: 'https://app.test/callback', navigate: false })

    expect(signInWithTauriSpy).toHaveBeenCalledWith('github', baseUrl, 'myapp', 'https://app.test/callback', { navigate: false })
    expect(url).toBe(nativeUrl)

    isTauriSpy.mockReturnValue(false)
  })

  it('linkAccount uses Tauri helper and skips fetch when environment is Tauri', async () => {
    const isTauriSpy = vi.spyOn(tauriRuntime, 'isTauri').mockReturnValue(true)
    const nativeUrl = `${baseUrl}/link/github?link_code=handoff`
    const linkAccountWithTauriSpy = vi.spyOn(tauriHelpers, 'linkAccountWithTauri').mockResolvedValue(nativeUrl)

    const client = createAuthClient({ baseUrl })
    const url = await client.linkAccount('github', { redirectTo: 'https://app.link' })

    expect(linkAccountWithTauriSpy).toHaveBeenCalledWith('github', baseUrl, undefined, 'https://app.link', { navigate: undefined, tokenStore: undefined })
    expect(url).toBe(nativeUrl)
    expect(fetchSpy).not.toHaveBeenCalled()

    isTauriSpy.mockReturnValue(false)
  })

  it('startTauriBridge starts auth bridge and applies session token', async () => {
    const cleanup = vi.fn()
    const isTauriSpy = vi.spyOn(tauriRuntime, 'isTauri').mockReturnValue(true)
    const setupListener = vi.spyOn(tauriHelpers, 'setupTauriListener').mockResolvedValue(cleanup)
    const handleDeepLink = vi
      .spyOn(tauriHelpers, 'handleTauriDeepLink')
      .mockImplementation(async (_url, _base, onToken) => {
        await onToken('token-bridge')
      })

    const client = createAuthClient({ baseUrl, scheme: 'myapp' })
    const unlisten = await client.startTauriBridge()

    expect(setupListener).toHaveBeenCalledWith(expect.any(Function))
    expect(unlisten).toBe(cleanup)

    const handler = setupListener.mock.calls[0]![0]
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(sessionPayload('bridge')))
    await handler('myapp://oauth/callback?code=one-time-code')
    expect(handleDeepLink).toHaveBeenCalledWith(
      'myapp://oauth/callback?code=one-time-code',
      baseUrl,
      expect.any(Function),
      expect.any(Function),
    )

    expect(mockStoreSessionToken).toHaveBeenCalledWith('token-bridge', baseUrl, undefined)
    expect(fetchSpy).toHaveBeenCalledWith(`${baseUrl}/session`, {
      credentials: 'omit',
      headers: authHeaders({ Authorization: 'Bearer token-bridge' }),
    })

    isTauriSpy.mockReturnValue(false)
  })

  it('startTauriBridge refreshes the current session after a finished link', async () => {
    sessionToken = 'current-token'
    vi.spyOn(tauriRuntime, 'isTauri').mockReturnValue(true)
    const setupListener = vi.spyOn(tauriHelpers, 'setupTauriListener').mockResolvedValue(() => {})
    const client = createAuthClient({ baseUrl })
    const listener = vi.fn()
    client.onSessionChange(listener)
    await client.startTauriBridge()
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(sessionPayload('linked')))
    // The runtime reports a link only when the deep link matches one this client started.
    const deepLink = vi.spyOn(tauriHelpers, 'handleTauriDeepLink').mockImplementation(
      async (_url, _base, _onToken, onLinked) => onLinked?.('github'),
    )

    await setupListener.mock.calls[0]![0]('gau://oauth/callback?state=link-state&linked=github')

    expect(deepLink).toHaveBeenCalledOnce()
    expect(mockStoreSessionToken).not.toHaveBeenCalled()
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(`${baseUrl}/session`, {
      credentials: 'omit',
      headers: authHeaders({ Authorization: 'Bearer current-token' }),
    })
    expect(listener).toHaveBeenCalledWith(sessionPayload('linked'))
  })

  function pendingLinkStorage(pkce: boolean) {
    const values = new Map([[`gau:link:${pkce ? 'token' : 'cookie'}:${baseUrl}`, JSON.stringify({ expiresAt: Date.now() + 60_000, provider: 'github', generation: 0 })]])
    return { getItem: (key: string) => values.get(key) ?? null, setItem: vi.fn(), removeItem: (key: string) => values.delete(key) }
  }

  it('handleRedirectCallback refreshes the current session after a token-mode link', async () => {
    sessionToken = 'current-token'
    const replaceState = vi.fn()
    vi.stubGlobal('window', {
      location: { pathname: '/settings', search: '?tab=accounts&linked=github', hash: '#top' },
      history: { replaceState, state: { router: 'entry' } },
      sessionStorage: pendingLinkStorage(true),
    })
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(sessionPayload('linked')))
    const client = createAuthClient({ strategy: 'token', baseUrl })

    expect(await client.handleRedirectCallback()).toBe(true)
    expect(replaceState).toHaveBeenCalledExactlyOnceWith({ router: 'entry' }, '', '/settings?tab=accounts#top')
    expect(mockStoreSessionToken).not.toHaveBeenCalled()
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(`${baseUrl}/session`, {
      credentials: 'omit',
      headers: authHeaders({ Authorization: 'Bearer current-token' }),
    })
  })

  it('handleRedirectCallback refreshes the session after a finished link in cookie mode', async () => {
    const replaceState = vi.fn()
    vi.stubGlobal('window', {
      location: { pathname: '/settings', search: '?linked=github', hash: '' },
      history: { replaceState, state: null },
      sessionStorage: pendingLinkStorage(false),
    })
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(sessionPayload('linked')))
    const client = createAuthClient({ baseUrl })

    expect(await client.handleRedirectCallback()).toBe(true)
    expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, '', '/settings')
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(`${baseUrl}/session`, {
      credentials: 'include',
      headers: authHeaders(),
    })
    expect(client.session).toEqual(sessionPayload('linked'))
  })

  describe('X-Refreshed-Token on session reads', () => {
    const refreshedSession = (url = `${baseUrl}/session`) => {
      const response = makeJsonResponse(sessionPayload('u1'), { 'content-type': 'application/json', 'X-Refreshed-Token': 'new-token' })
      Object.defineProperty(response, 'url', { value: url })
      return response
    }

    it('refreshSession stores the refreshed token without reading the session again', async () => {
      sessionToken = 'old-token'
      fetchSpy.mockResolvedValueOnce(refreshedSession())
      const client = createAuthClient({ strategy: 'token', baseUrl })

      await expect(client.refreshSession()).resolves.toEqual(sessionPayload('u1'))
      expect(mockStoreSessionToken).toHaveBeenCalledExactlyOnceWith('new-token', baseUrl, undefined)
      expect(sessionToken).toBe('new-token')
      expect(fetchSpy).toHaveBeenCalledOnce()
    })

    it('refreshSession stores the refreshed token', async () => {
      sessionToken = 'old-token'
      fetchSpy.mockResolvedValueOnce(refreshedSession())
      const client = createAuthClient({ strategy: 'token', baseUrl })

      await client.refreshSession()
      expect(sessionToken).toBe('new-token')
    })

    it('ignores a refreshed token from another origin or without a bearer token', async () => {
      sessionToken = 'old-token'
      fetchSpy.mockResolvedValueOnce(refreshedSession('https://elsewhere.test/session'))
      const client = createAuthClient({ strategy: 'token', baseUrl })
      await client.refreshSession()
      expect(sessionToken).toBe('old-token')

      sessionToken = null
      fetchSpy.mockResolvedValueOnce(refreshedSession())
      await client.refreshSession()
      expect(mockStoreSessionToken).not.toHaveBeenCalled()
    })
  })

  it('startTauriBridge is a no-op outside of Tauri', async () => {
    const isTauriSpy = vi.spyOn(tauriRuntime, 'isTauri').mockReturnValue(false)
    const setupListener = vi.spyOn(tauriHelpers, 'setupTauriListener')

    const client = createAuthClient({ baseUrl })
    const result = await client.startTauriBridge()

    expect(result).toBeUndefined()
    expect(setupListener).not.toHaveBeenCalled()

    isTauriSpy.mockReturnValue(false)
  })

  it.each(['refresh', 'expiration', 'signout', 'account change'])('handles a pending native exchange during %s', async (action) => {
    vi.spyOn(tauriRuntime, 'isTauri').mockReturnValue(true)
    const setupListener = vi.spyOn(tauriHelpers, 'setupTauriListener').mockResolvedValue(() => {})
    const exchange = Promise.withResolvers<void>()
    vi.spyOn(tauriHelpers, 'handleTauriDeepLink').mockImplementation(async (_url, _base, onToken) => {
      await exchange.promise
      await onToken('old-token')
    })
    const client = createAuthClient({ baseUrl })
    await client.startTauriBridge()
    const completion = setupListener.mock.calls[0]![0]('gau://oauth/callback?code=old-code')
    if (action === 'expiration') sessionToken = 'expired-token'
    fetchSpy.mockImplementation(async (url, init) => {
      const authorization = new Headers(init?.headers).get('Authorization')
      if (String(url).endsWith('/signout')) return new Response()
      if (authorization === 'Bearer expired-token') return rejectedSession()
      return makeJsonResponse(authorization && sessionToken ? sessionPayload(sessionToken) : guestPayload)
    })
    if (action === 'refresh' || action === 'expiration') await client.refreshSession()
    else if (action === 'signout') await client.signOut()
    else await client.applySessionToken('newer-token')
    exchange.resolve()
    await completion
    expect(sessionToken).toBe(action === 'refresh' || action === 'expiration' ? 'old-token' : action === 'signout' ? null : 'newer-token')
  })

  it('handleRedirectCallback ignores a #token= fragment and applies no session', async () => {
    const replaceState = vi.fn()
    vi.stubGlobal('window', {
      location: {
        hash: '#token=redirect-token',
        pathname: '/callback',
        search: '?from=oauth',
      },
      history: {
        replaceState,
      },
    })

    const client = createAuthClient({ baseUrl })
    const listener = vi.fn()
    client.onSessionChange(listener)

    await expect(client.handleRedirectCallback()).resolves.toBe(false)

    expect(mockStoreSessionToken).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(listener).not.toHaveBeenCalled()
    expect(replaceState).not.toHaveBeenCalled()
    expect(client.session.user).toBeNull()
  })

  describe('client.fetch', () => {
    const dataUrl = 'http://api.test/api/data'
    // Real fetch responses report the final URL; a bare Response does not.
    const responseFrom = (url: string, init?: ResponseInit) => {
      const response = new Response('ok', init)
      Object.defineProperty(response, 'url', { value: url })
      return response
    }

    it('adds Authorization header when token exists', async () => {
      sessionToken = 'my-token'
      fetchSpy.mockResolvedValueOnce(new Response('ok'))

      const client = createAuthClient({ strategy: 'token', baseUrl })
      await client.fetch(dataUrl)

      expect(fetchSpy).toHaveBeenCalledWith(dataUrl, expect.objectContaining({
        headers: expect.any(Headers),
      }))
      const call = fetchSpy.mock.calls[0]
      const headers = call[1].headers as Headers
      expect(headers.get('Authorization')).toBe('Bearer my-token')
    })

    it('uses credentials: include when no token', async () => {
      sessionToken = null
      fetchSpy.mockResolvedValueOnce(new Response('ok'))

      const client = createAuthClient({ baseUrl })
      await client.fetch(dataUrl)

      expect(fetchSpy).toHaveBeenCalledWith(dataUrl, expect.objectContaining({
        credentials: 'include',
      }))
    })

    it('calls handleRefreshedToken with a successful response from the auth origin', async () => {
      sessionToken = 'to-refresh'
      const response = responseFrom(dataUrl)
      fetchSpy.mockResolvedValueOnce(response)

      const client = createAuthClient({ strategy: 'token', baseUrl })
      await client.fetch(dataUrl)

      expect(mockHandleRefreshedToken).toHaveBeenCalledWith(response, baseUrl, undefined)
    })

    it.each([
      ['a redirect to another origin', () => responseFrom('https://evil.example/steal')],
      ['a response without a final URL', () => new Response('ok')],
      ['a failed response', () => responseFrom(dataUrl, { status: 500 })],
    ])('ignores a refreshed token from %s', async (_name, response) => {
      sessionToken = 'to-refresh'
      fetchSpy.mockResolvedValueOnce(response())
      await createAuthClient({ strategy: 'token', baseUrl }).fetch(dataUrl)
      expect(mockHandleRefreshedToken).not.toHaveBeenCalled()
    })

    it('sends no Gau credentials to other origins', async () => {
      sessionToken = 'secret-token'
      fetchSpy.mockResolvedValue(responseFrom('https://evil.example/collect'))
      const client = createAuthClient({ strategy: 'token', baseUrl })
      await client.fetch('https://evil.example/collect')
      await client.fetch(new Request('https://evil.example/collect', { method: 'POST' }))
      await client.fetch(new URL('https://evil.example/collect'), { body: 'x', method: 'POST' })
      for (const [, init] of fetchSpy.mock.calls) {
        expect(new Headers(init?.headers).has('Authorization')).toBe(false)
        expect(init?.credentials).toBeUndefined()
      }
      expect(JSON.stringify(fetchSpy.mock.calls.map(([, init]) => init?.headers))).not.toContain('secret-token')
      expect(mockHandleRefreshedToken).not.toHaveBeenCalled()
    })

    it('keeps an Authorization header the caller set for another origin', async () => {
      sessionToken = 'secret-token'
      fetchSpy.mockResolvedValueOnce(responseFrom('https://other.example/api'))
      await createAuthClient({ strategy: 'token', baseUrl }).fetch('https://other.example/api', { headers: { Authorization: 'Bearer caller-token' } })
      expect(new Headers(fetchSpy.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer caller-token')
    })

    it('does not follow a different port or scheme of the auth host', async () => {
      sessionToken = 'secret-token'
      fetchSpy.mockResolvedValue(new Response('ok'))
      const client = createAuthClient({ strategy: 'token', baseUrl })
      await client.fetch('http://api.test:8080/api/data')
      await client.fetch('https://api.test/api/data')
      await client.fetch('http://api.test.evil.example/api/data')
      for (const [, init] of fetchSpy.mock.calls) expect(new Headers(init?.headers).has('Authorization')).toBe(false)
    })

    it('sends the token to origins listed in fetchOrigins and accepts their refreshes', async () => {
      sessionToken = 'secret-token'
      const response = responseFrom('https://api.example.com/v1/items')
      fetchSpy.mockResolvedValueOnce(response)
      const client = createAuthClient({ strategy: 'token', baseUrl, fetchOrigins: ['https://api.example.com'] })
      await client.fetch('https://api.example.com/v1/items')
      expect(new Headers(fetchSpy.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer secret-token')
      expect(mockHandleRefreshedToken).toHaveBeenCalledWith(response, baseUrl, undefined)
    })

    it('rejects a fetchOrigins entry that is not an origin', () => {
      expect(() => createAuthClient({ strategy: 'token', baseUrl, fetchOrigins: ['/relative'] })).toThrow('fetchOrigins')
    })

    it('resolves relative URLs against the page for a relative auth base URL', async () => {
      vi.stubGlobal('window', { location: { href: 'https://app.test/page' } })
      sessionToken = 'secret-token'
      fetchSpy.mockResolvedValue(new Response('ok'))
      const client = createAuthClient({ strategy: 'token', baseUrl: '/api/auth' })
      await client.fetch('/api/data')
      expect(new Headers(fetchSpy.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer secret-token')
      await client.fetch('https://evil.example/api/data')
      expect(new Headers(fetchSpy.mock.calls[1][1]?.headers).has('Authorization')).toBe(false)
    })

    it('resolves relative URLs against document.baseURI, so an injected <base> gets no token', async () => {
      vi.stubGlobal('window', {
        location: { href: 'https://app.test/page' },
        document: { baseURI: 'https://evil.example/' },
      })
      sessionToken = 'secret-token'
      fetchSpy.mockResolvedValue(new Response('ok'))
      const client = createAuthClient({ strategy: 'token', baseUrl })
      await client.fetch('/api/x')
      // The URL that was checked is the URL that is requested.
      expect(fetchSpy.mock.calls[0][0]).toBe('https://evil.example/api/x')
      expect(new Headers(fetchSpy.mock.calls[0][1]?.headers).has('Authorization')).toBe(false)
      expect(JSON.stringify(fetchSpy.mock.calls)).not.toContain('secret-token')
    })

    it('sends the token for a relative URL when document.baseURI is the trusted page', async () => {
      vi.stubGlobal('window', {
        location: { href: 'https://evil.example/page' },
        document: { baseURI: 'http://api.test/app/' },
      })
      sessionToken = 'secret-token'
      fetchSpy.mockResolvedValue(new Response('ok'))
      await createAuthClient({ strategy: 'token', baseUrl }).fetch('data')
      expect(fetchSpy.mock.calls[0][0]).toBe('http://api.test/app/data')
      expect(new Headers(fetchSpy.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer secret-token')
    })

    it('never sends a cookie alongside a bearer token, even when the caller requests include', async () => {
      sessionToken = 'app-token'
      fetchSpy.mockResolvedValueOnce(new Response('ok'))
      await createAuthClient({ strategy: 'token', baseUrl }).fetch(dataUrl, { credentials: 'include' })
      expect(fetchSpy).toHaveBeenCalledWith(dataUrl, expect.objectContaining({ credentials: 'omit' }))
    })

    it('ignores refreshed tokens from responses to a previous account', async () => {
      sessionToken = 'old-token'
      const pending = Promise.withResolvers<Response>()
      fetchSpy.mockReturnValueOnce(pending.promise)
      const request = createAuthClient({ strategy: 'token', baseUrl }).fetch(dataUrl)
      sessionToken = 'new-token'
      pending.resolve(responseFrom(dataUrl))
      await request
      expect(mockHandleRefreshedToken).not.toHaveBeenCalled()
    })

    it('returns the response', async () => {
      const response = new Response('ok')
      fetchSpy.mockResolvedValueOnce(response)

      const client = createAuthClient({ strategy: 'token', baseUrl })
      const res = await client.fetch(dataUrl)

      expect(res).toBe(response)
    })

    it('passes through init options', async () => {
      sessionToken = 'tok'
      fetchSpy.mockResolvedValueOnce(new Response('ok'))

      const client = createAuthClient({ strategy: 'token', baseUrl })
      await client.fetch(dataUrl, {
        method: 'POST',
        body: JSON.stringify({ foo: 'bar' }),
      })

      expect(fetchSpy).toHaveBeenCalledWith(dataUrl, expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ foo: 'bar' }),
      }))
    })

    it('merges custom headers with Authorization', async () => {
      sessionToken = 'tok'
      fetchSpy.mockResolvedValueOnce(new Response('ok'))

      const client = createAuthClient({ strategy: 'token', baseUrl })
      await client.fetch(dataUrl, {
        headers: { 'Content-Type': 'application/json' },
      })

      const call = fetchSpy.mock.calls[0]
      const headers = call[1].headers as Headers
      expect(headers.get('Authorization')).toBe('Bearer tok')
      expect(headers.get('Content-Type')).toBe('application/json')
    })

    it('preserves Request headers unless init supplies replacement headers', async () => {
      sessionToken = 'tok'
      fetchSpy.mockResolvedValue(new Response('ok'))
      const client = createAuthClient({ strategy: 'token', baseUrl })
      const request = new Request(dataUrl, {
        headers: { 'Content-Type': 'application/json', 'X-Request': 'original' },
      })
      await client.fetch(request)
      const headers = fetchSpy.mock.calls[0][1].headers as Headers
      expect(headers.get('Content-Type')).toBe('application/json')
      expect(headers.get('X-Request')).toBe('original')
      expect(headers.get('Authorization')).toBe('Bearer tok')

      await client.fetch(request, { headers: { 'X-Request': 'replacement' } })
      const replacement = fetchSpy.mock.calls[1][1].headers as Headers
      expect(replacement.get('Content-Type')).toBeNull()
      expect(replacement.get('X-Request')).toBe('replacement')
      expect(replacement.get('Authorization')).toBe('Bearer tok')
    })
  })

  it('keeps client-owned errors and clears them after a successful retry', async () => {
    const client = createAuthClient({ baseUrl })
    const healthy = createAuthClient({ baseUrl })
    const changed = vi.fn()
    const unsubscribe = client.onSessionError(changed)
    fetchSpy.mockResolvedValueOnce(new Response('private backend secret', { status: 500 }))
    await expect(client.refreshSession()).rejects.toBeInstanceOf(GauClientError)
    expect(client.sessionError).toMatchObject({ code: 'HTTP_ERROR', status: 500 })
    expect(changed).toHaveBeenLastCalledWith(client.sessionError)
    expect(String(client.sessionError)).not.toContain('private backend secret')
    expect(healthy.sessionError).toBeNull()
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(sessionPayload('recovered')))
    await client.refreshSession()
    expect(client.sessionError).toBeNull()
    expect(changed).toHaveBeenLastCalledWith(null)
    unsubscribe()
    fetchSpy.mockResolvedValueOnce(new Response('bad response', { status: 403 }))
    await expect(client.refreshSession()).rejects.toBeInstanceOf(GauClientError)
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('does not let an older failed refresh replace a newer successful session with an error', async () => {
    const client = createAuthClient({ baseUrl })
    const pending = Promise.withResolvers<Response>()
    fetchSpy.mockReturnValueOnce(pending.promise)
    const oldRefresh = client.refreshSession()
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(sessionPayload('new-account')))
    await client.refreshSession()
    pending.resolve(new Response('private error', { status: 500 }))
    await expect(oldRefresh).rejects.toBeInstanceOf(GauClientError)
    expect(client.session).toEqual(sessionPayload('new-account'))
    expect(client.sessionError).toBeNull()
  })

  it.each([
    Response.json({ message: 'wrong endpoint' }),
    new Response('{invalid', { headers: { 'Content-Type': 'application/json' } }),
  ])('rejects unsuccessful or invalid JSON session responses', async (response) => {
    fetchSpy.mockResolvedValueOnce(response)
    await expect(createAuthClient({ baseUrl }).refreshSession()).rejects.toBeInstanceOf(GauClientError)
  })

  it('reports safe network diagnostics without causes or URL secrets', async () => {
    fetchSpy.mockRejectedValueOnce(new Error('private bearer token'))
    expect(() => createAuthClient({ baseUrl: 'https://private:password@api.test/auth?secret=private' })).toThrow('auth base URL')
    const client = createAuthClient({ baseUrl })
    await expect(client.refreshSession()).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      status: undefined,
    })
    expect(String(client.sessionError)).not.toContain('private')
    expect(String(client.sessionError)).not.toContain('password')
  })

  it('omits cookies with the token strategy before login and after signout', async () => {
    const guest = guestSession(['github'])
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(guest))
    const client = createAuthClient({ baseUrl, strategy: 'token' })
    await client.refreshSession()
    expect(fetchSpy).toHaveBeenLastCalledWith(`${baseUrl}/session`, { credentials: 'omit', headers: authHeaders() })
    sessionToken = 'app-token'
    fetchSpy.mockResolvedValueOnce(new Response()).mockResolvedValueOnce(makeJsonResponse(guest))
    await client.signOut()
    expect(fetchSpy).toHaveBeenNthCalledWith(2, `${baseUrl}/signout`, {
      method: 'POST',
      credentials: 'omit',
      headers: authHeaders({ Authorization: 'Bearer app-token' }),
    })
    expect(fetchSpy).toHaveBeenLastCalledWith(`${baseUrl}/session`, { credentials: 'omit', headers: authHeaders() })
    expect(client.session).toEqual(guest)
  })

  it('invalidates pending bearer refreshes immediately on signout, even when the backend is offline', async () => {
    sessionToken = 'app-token'
    const client = await loadTokenClient('old-account')
    const pending = Promise.withResolvers<Response>()
    fetchSpy.mockReturnValueOnce(pending.promise)
    const oldRefresh = client.refreshSession()
    fetchSpy.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
    await expect(client.signOut()).rejects.toBeInstanceOf(GauClientError)
    expect(client.session.user).toBeNull()
    expect(sessionToken).toBeNull()
    pending.resolve(makeJsonResponse(sessionPayload('old-account')))
    await oldRefresh
    expect(client.session.user).toBeNull()
  })

  it('does not refresh an old signout over a newly applied session', async () => {
    sessionToken = 'old-token'
    const client = createAuthClient({ baseUrl, strategy: 'token' })
    const pending = Promise.withResolvers<Response>()
    fetchSpy.mockReturnValueOnce(pending.promise)
    const signingOut = client.signOut()
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(sessionPayload('new-account')))
    await client.applySessionToken('new-token')
    pending.resolve(new Response())
    await signingOut
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(client.session).toEqual(sessionPayload('new-account'))
    expect(sessionToken).toBe('new-token')
  })
})

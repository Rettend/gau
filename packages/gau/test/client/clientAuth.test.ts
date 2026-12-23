import type { GauSession } from '../../src'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import * as token from '../../src/client/token'
import { createClientAuth } from '../../src/client/shared/clientAuth'
import { ErrorCodes, GauClientError, createAuthClient } from '../../src/client/vanilla'
import * as tauriRuntime from '../../src/runtimes/tauri'
import { guest as guestSession, signedIn } from './sessions'

function createSession(id: string): GauSession {
  return signedIn(id)
}

function createClient(overrides: Record<string, unknown> = {}) {
  return {
    fetch: vi.fn(),
    refreshSession: vi.fn().mockResolvedValue(createSession('refresh')),
    handleRedirectCallback: vi.fn().mockResolvedValue(false),
    onSessionChange: vi.fn(() => vi.fn()),
    startTauriBridge: vi.fn(),
    signIn: vi.fn().mockResolvedValue('https://auth.test/sign-in'),
    linkAccount: vi.fn().mockResolvedValue('https://auth.test/link'),
    unlinkAccount: vi.fn().mockResolvedValue(undefined),
    signOut: vi.fn(),
    sessionError: null,
    onSessionError: vi.fn(() => vi.fn()),
    pluginState: {},
    pluginActions: {},
    onPluginStateChange: vi.fn(() => vi.fn()),
    ...overrides,
  } as any
}

const inTauri = () => vi.spyOn(tauriRuntime, 'isTauri').mockReturnValue(true)

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://app.test', href: 'https://app.test/current' } })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('client auth controller', () => {
  it('publishes plugin state on mount, not while the framework component is being set up', () => {
    // Solid 2 refuses signal writes during component setup, so construction must not publish.
    const state = { count: 0 }
    const client = createClient({ pluginState: state, onPluginStateChange: vi.fn(() => vi.fn()) })
    const setPluginState = vi.fn()
    const auth = createClientAuth({ client, setSession: vi.fn(), setPluginState, refreshOnMount: false })
    expect(setPluginState).not.toHaveBeenCalled()
    const unmount = auth.mount()
    expect(setPluginState).toHaveBeenCalledExactlyOnceWith(state)
    unmount()
  })

  it('uses browser redirect defaults and lets the client own sign-in navigation', async () => {
    const client = createClient()
    const auth = createClientAuth({
      client,
      setSession: vi.fn(),
    })

    await expect(auth.controls.signIn('github', { navigate: false })).resolves.toBe('https://auth.test/sign-in')
    await expect(auth.controls.linkAccount('github', { navigate: false })).resolves.toBe('https://auth.test/link')

    expect(client.signIn).toHaveBeenCalledWith('github', { redirectTo: 'https://app.test', navigate: false })
    expect(client.linkAccount).toHaveBeenCalledWith('github', { redirectTo: 'https://app.test/current', navigate: false })
  })

  it('uses configured redirect defaults and avoids browser navigation in Tauri', async () => {
    inTauri()
    const client = createClient()
    const auth = createClientAuth({
      client,
      redirectTo: 'https://default.test/redirect',
      setSession: vi.fn(),
    })

    await auth.controls.linkAccount('github')

    expect(client.linkAccount).toHaveBeenCalledWith('github', { redirectTo: 'https://default.test/redirect', navigate: undefined })
  })

  it('does not replace the native client deep-link default with a browser origin', async () => {
    inTauri()
    const client = createClient()
    const auth = createClientAuth({ client, setSession: vi.fn() })
    await auth.controls.signIn('github')
    expect(client.signIn).toHaveBeenCalledWith('github', { redirectTo: undefined, navigate: undefined })
  })

  it('delivers existing and changing session errors until the provider is disposed', () => {
    const error = new Error('session unavailable')
    const unsubscribe = vi.fn()
    let publish!: (error: unknown) => void
    const client = createClient({
      sessionError: error,
      onSessionError: vi.fn((listener: (error: unknown) => void) => {
        publish = listener
        return unsubscribe
      }),
    })
    const onSessionError = vi.fn()
    const auth = createClientAuth({ client, setSession: vi.fn(), onSessionError, refreshOnMount: false })
    const dispose = auth.mount()
    expect(onSessionError).toHaveBeenCalledWith(error)
    publish(null)
    expect(onSessionError).toHaveBeenLastCalledWith(null)
    dispose()
    expect(unsubscribe).toHaveBeenCalledOnce()
    publish(error)
    expect(onSessionError).toHaveBeenCalledTimes(2)
  })

  it('handles redirect callbacks without fallback refresh', async () => {
    const unsubscribe = vi.fn()
    const onReady = vi.fn()
    const setSession = vi.fn()
    const handleRedirectCallback = vi.fn().mockResolvedValue(true)
    const client = createClient({
      handleRedirectCallback,
      onSessionChange: vi.fn((listener: (session: GauSession) => void) => {
        listener(createSession('listener'))
        return unsubscribe
      }),
    })

    const auth = createClientAuth({ client, setSession, onReady })
    const cleanup = auth.mount()
    await Promise.resolve()

    expect(setSession).toHaveBeenCalledWith(createSession('listener'))
    expect(handleRedirectCallback).toHaveBeenCalledOnce()
    expect(client.refreshSession).not.toHaveBeenCalled()
    expect(onReady).toHaveBeenCalledOnce()

    cleanup()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('waits for fallback refresh before calling onReady', async () => {
    const onReady = vi.fn()
    let resolveRefresh!: (session: GauSession) => void
    const client = createClient({
      refreshSession: vi.fn().mockImplementation(
        () =>
          new Promise<GauSession>((resolve) => {
            resolveRefresh = resolve
          }),
      ),
    })

    const auth = createClientAuth({ client, setSession: vi.fn(), onReady })
    auth.mount()
    await Promise.resolve()

    expect(client.refreshSession).toHaveBeenCalledOnce()
    expect(onReady).not.toHaveBeenCalled()

    resolveRefresh(createSession('refresh'))
    await Promise.resolve()
    await Promise.resolve()

    expect(onReady).toHaveBeenCalledOnce()
  })

  it('skips the mount refresh when an external hydration session is present', async () => {
    const onReady = vi.fn()
    const client = createClient()
    const auth = createClientAuth({
      client,
      refreshOnMount: false,
      setSession: vi.fn(),
      onReady,
    })

    auth.mount()
    await Promise.resolve()
    await Promise.resolve()

    expect(client.handleRedirectCallback).toHaveBeenCalledOnce()
    expect(client.refreshSession).not.toHaveBeenCalled()
    expect(onReady).toHaveBeenCalledOnce()
  })

  it('loads the native token session even when server hydration supplied a session', async () => {
    inTauri()
    const client = createClient()
    const auth = createClientAuth({
      client,
      setSession: vi.fn(),
      refreshOnMount: false,
    })
    const dispose = auth.mount()
    await Promise.resolve()
    await Promise.resolve()
    expect(client.refreshSession).toHaveBeenCalledOnce()
    dispose()
  })

  it('recovers an expired Tauri session and clears the previous error', async () => {
    inTauri()
    const baseUrl = 'https://auth.test/api/auth'
    const expiredToken = 'expired-token'
    const previousSession = { ...createSession('previous'), providers: ['github'] }
    const guest = guestSession(['github'])
    let sessionToken: string | null = expiredToken
    vi.spyOn(token, 'getSessionToken').mockImplementation(() => sessionToken)
    vi.spyOn(token, 'clearSessionToken').mockImplementation(() => {
      sessionToken = null
    })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(previousSession))
      .mockResolvedValueOnce(new Response('unavailable', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)

    const client = createAuthClient({ baseUrl, strategy: 'token' })
    vi.spyOn(client, 'startTauriBridge').mockResolvedValue(undefined)
    await client.refreshSession()
    const previousError = await client.refreshSession().catch((error: unknown) => error)
    expect(client.sessionError).toBe(previousError)
    expect(client.session).toEqual(previousSession)

    const notified = vi.fn()
    const setSession = vi.fn()
    const onSessionError = vi.fn()
    const onReady = vi.fn()
    client.onSessionChange(notified)
    fetchMock.mockClear()
    fetchMock
      .mockResolvedValueOnce(Response.json({ error: { code: 'SESSION_INVALID', message: 'Invalid session' } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json(guest))

    const auth = createClientAuth({
      client,
      refreshOnMount: false,
      setSession,
      onSessionError,
      onReady,
    })
    const dispose = auth.mount()
    await vi.waitFor(() => {
      expect(setSession).toHaveBeenCalledWith(guest)
      expect(onReady).toHaveBeenCalledOnce()
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenNthCalledWith(1, `${baseUrl}/session`, {
      credentials: 'omit',
      headers: new Headers({ Accept: 'application/json', Authorization: `Bearer ${expiredToken}` }),
    })
    expect(fetchMock).toHaveBeenNthCalledWith(2, `${baseUrl}/session`, {
      credentials: 'omit', headers: new Headers({ Accept: 'application/json' }),
    })
    expect(sessionToken).toBeNull()
    expect(client.session).toEqual(guest)
    expect(client.sessionLoaded).toBe(true)
    expect(client.sessionError).toBeNull()
    expect(notified).toHaveBeenCalledOnce()
    expect(notified).toHaveBeenCalledWith(guest)
    expect(onSessionError).toHaveBeenNthCalledWith(1, previousError)
    expect(onSessionError).toHaveBeenLastCalledWith(null)
    expect(onReady).toHaveBeenCalledOnce()
    dispose()
  })

  it('does not apply late mount refreshes after disposal', async () => {
    let resolveRefresh!: (session: GauSession) => void
    const setSession = vi.fn()
    const onReady = vi.fn()
    const client = createClient({
      refreshSession: vi.fn().mockImplementation(
        () =>
          new Promise<GauSession>((resolve) => {
            resolveRefresh = resolve
          }),
      ),
    })
    const auth = createClientAuth({ client, setSession, onReady })

    const cleanup = auth.mount()
    await Promise.resolve()
    cleanup()
    resolveRefresh(createSession('late'))
    await Promise.resolve()
    await Promise.resolve()

    expect(setSession).not.toHaveBeenCalled()
    expect(onReady).not.toHaveBeenCalled()
  })

  it('logs detached initialization failures without an unhandled rejection', async () => {
    const error = new Error('redirect failed')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const client = createClient({
      handleRedirectCallback: vi.fn().mockRejectedValue(error),
    })
    const auth = createClientAuth({ client, setSession: vi.fn() })

    auth.mount()
    await Promise.resolve()
    await Promise.resolve()

    expect(logged).toHaveBeenCalledWith('Failed to initialize auth client', error)
  })

  it('cleans up a late Tauri bridge subscription after disposal', async () => {
    inTauri()
    const unlisten = vi.fn()
    let resolveBridge!: (cleanup: () => void) => void
    const client = createClient({
      handleRedirectCallback: vi.fn().mockResolvedValue(true),
      startTauriBridge: vi.fn().mockImplementation(
        () =>
          new Promise<() => void>((resolve) => {
            resolveBridge = resolve
          }),
      ),
    })

    const auth = createClientAuth({
      client,
      setSession: vi.fn(),
    })

    const cleanup = auth.mount()
    cleanup()
    resolveBridge(unlisten)
    await Promise.resolve()

    expect(unlisten).toHaveBeenCalledOnce()
    expect(client.refreshSession).not.toHaveBeenCalled()
  })

  it('logs detached Tauri bridge failures', async () => {
    inTauri()
    const error = new Error('bridge failed')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const client = createClient({
      handleRedirectCallback: vi.fn().mockResolvedValue(true),
      startTauriBridge: vi.fn().mockRejectedValue(error),
    })
    const auth = createClientAuth({
      client,
      setSession: vi.fn(),
    })

    auth.mount()
    await Promise.resolve()
    await Promise.resolve()

    expect(logged).toHaveBeenCalledWith('Failed to start Tauri auth bridge', error)
  })

  it('propagates unlink failures instead of logging them', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const error = new GauClientError(ErrorCodes.CANNOT_UNLINK_LAST_LOGIN, 400)
    const client = createClient({
      unlinkAccount: vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(error),
    })

    const auth = createClientAuth({ client, setSession: vi.fn() })

    await auth.controls.unlinkAccount('github')
    await expect(auth.controls.unlinkAccount('google')).rejects.toBe(error)

    expect(client.unlinkAccount).toHaveBeenNthCalledWith(1, 'github')
    expect(client.unlinkAccount).toHaveBeenNthCalledWith(2, 'google')
    expect(logged).not.toHaveBeenCalled()
  })
})

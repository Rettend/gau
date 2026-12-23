import type { ClientPluginHost, GauClientPlugin } from '../../src/client/vanilla'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import * as token from '../../src/client/token'
import { createAuthClient, GauClientError } from '../../src/client/vanilla'
import { impersonationClient, isImpersonating } from '../../src/plugins/impersonation/client'
import { LAST_PROVIDER_COOKIE_NAME, lastUsedProviderClient } from '../../src/plugins/lastUsedProvider/client'
import * as tauri from '../../src/runtimes/tauri/flows'
import * as tauriRuntime from '../../src/runtimes/tauri'
import { guest as guestSession, signedIn as userSession } from './sessions'

const baseUrl = '/api/auth'
const guest = guestSession()
const signedIn = userSession('user')

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('vanilla client plugins', () => {
  it('sets up each plugin once and exposes the host, actions, and live state', async () => {
    type State = { count: number, flag: boolean }
    type Actions = { update: (count: number, flag: boolean) => Promise<void> }
    let host!: ClientPluginHost<State>
    const plugin: GauClientPlugin<'test', State, Actions> = {
      id: 'test',
      setup: vi.fn((input) => {
        host = input
        return {
          state: { count: NaN, flag: false },
          actions: {
            async update(count: number, flag: boolean) {
              await host.request('/test/run', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
              })
              host.setState({ count, flag })
            },
          },
        }
      }),
    }
    const fetch = vi.fn(async () => new Response())
    vi.stubGlobal('fetch', fetch)
    vi.spyOn(token, 'getSessionToken').mockReturnValue('token')
    const client = createAuthClient({ baseUrl, strategy: 'token', plugins: { test: plugin } })
    const listener = vi.fn()
    const unsubscribe = client.onPluginStateChange(listener)

    expect(plugin.setup).toHaveBeenCalledTimes(1)
    expect(host.baseUrl).toBe(baseUrl)
    expect(host.session).toBe(client.session)
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...signedIn, accounts: [], providers: [] }))
    await client.refreshSession()
    expect(host.session.user?.id).toBe('user')
    expect(client.pluginActions.update).toBe(client.update)
    expect(client.pluginState).toEqual({ count: NaN, flag: false })
    host.setState({ count: NaN })
    expect(listener).not.toHaveBeenCalled()

    await client.update(1, true)
    expect(fetch).toHaveBeenCalledWith(`${baseUrl}/test/run`, {
      credentials: 'omit',
      method: 'POST',
      headers: new Headers({
        Accept: 'application/json', Authorization: 'Bearer token', 'Content-Type': 'application/json',
      }),
      body: '{}',
    })
    expect(listener).toHaveBeenCalledExactlyOnceWith({ count: 1, flag: true })
    expect(client.count).toBe(1)
    expect(client.flag).toBe(true)
    unsubscribe()
    host.setState({ count: 2 })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('observes refreshed and sign-out sessions before session listeners', async () => {
    const order: string[] = []
    let host!: ClientPluginHost<{ seen: boolean }>
    const onSessionChange = vi.fn((next) => {
      host.setState({ seen: !!next.user })
      order.push('plugin')
    })
    const plugin: GauClientPlugin<'test', { seen: boolean }> = {
      id: 'test',
      setup(input) {
        host = input
        return { state: { seen: false }, onSessionChange }
      },
    }
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(signedIn))
      .mockResolvedValueOnce(new Response())
      .mockResolvedValueOnce(Response.json(guest))
    vi.stubGlobal('fetch', fetch)
    const client = createAuthClient({ baseUrl, session: guest, plugins: { test: plugin } })
    client.onSessionChange(next => order.push(`listener:${client.seen}:${!!next.user}`))

    await host.refreshSession()
    await client.signOut()
    expect(onSessionChange.mock.calls).toEqual([[signedIn, guest], [guest, signedIn], [guest, guest]])
    expect(order).toEqual(['plugin', 'listener:true:true', 'plugin', 'listener:false:false', 'plugin', 'listener:false:false'])
  })

  it('observes sign-ins before browser navigation and before the Tauri opener', async () => {
    const steps: string[] = []
    vi.stubGlobal('window', {
      location: { set href(url: string) { steps.push(url) } },
    })
    const isTauri = vi.spyOn(tauriRuntime, 'isTauri').mockReturnValue(false)
    vi.spyOn(tauri, 'signInWithTauri').mockImplementation(async () => {
      steps.push('tauri opener')
      return 'tauri url'
    })
    const plugins = {
      test: { id: 'test', setup: () => ({ onSignIn: (provider: string) => steps.push(provider) }) },
    }
    const client = createAuthClient({ baseUrl, plugins })
    await client.signIn('github')
    isTauri.mockReturnValue(true)
    await createAuthClient({ baseUrl, plugins }).signIn('discord')
    expect(steps).toEqual(['github', `${baseUrl}/github`, 'discord', 'tauri opener'])
  })

  it('only observes email sign-in starts, not verification or linking', async () => {
    const onSignIn = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      status: 'verification-required', challengeId: 'challenge', expiresAt: 1, retryAfter: 0,
    })))
    const client = createAuthClient({
      baseUrl, plugins: { test: { id: 'test', setup: () => ({ onSignIn }) } },
    })
    await client.signIn('email', { email: 'user@example.test' })
    await client.signIn('email', { challengeId: 'challenge', code: '123456' }).catch(() => {})
    await client.linkAccount('email', { email: 'other@example.test' })
    expect(onSignIn).toHaveBeenCalledExactlyOnceWith('email')
  })

  it('rejects mismatched IDs and collisions with core and earlier plugins', () => {
    const plugin = { id: 'other', setup: () => ({ state: { count: 1 } }) }
    expect(() => createAuthClient({ baseUrl, plugins: { test: plugin } })).toThrow(/test.*other/)
    expect(() => createAuthClient({
      baseUrl, plugins: { test: { id: 'test', setup: () => ({ state: { refreshSession: 1 } }) } },
    })).toThrow(/test.*refreshSession/)
    expect(() => createAuthClient({
      baseUrl, plugins: { test: { id: 'test', setup: () => ({ state: { pluginActions: 1 } }) } },
    })).toThrow(/test.*pluginActions/)
    expect(() => createAuthClient({
      baseUrl, plugins: { other: plugin, test: { id: 'test', setup: () => ({ actions: { count: async () => {} } }) } },
    })).toThrow(/test.*count/)
  })

  it('normalizes action errors and isolates throwing lifecycle callbacks', async () => {
    const error = new Error('private details')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const later = vi.fn()
    const plugin: GauClientPlugin<'test', {}, { fail: () => Promise<void> }> = {
      id: 'test',
      setup() {
        return {
          actions: { fail() { throw error } },
          onSessionChange() { throw error },
          onSignIn() { throw error },
        }
      },
    }
    const client = createAuthClient({
      baseUrl, plugins: { test: plugin, later: { id: 'later', setup: () => ({ onSessionChange: later }) } },
    })
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(signedIn)))
    await expect(client.fail()).rejects.toBeInstanceOf(GauClientError)
    await expect(client.signIn('github')).resolves.toBe(`${baseUrl}/github`)
    await expect(client.refreshSession()).resolves.toEqual(signedIn)
    expect(later).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledTimes(2)
  })

  it('finishes an action and notifies later listeners when a state listener throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const plugin: GauClientPlugin<'test', { count: number }, { increment: () => Promise<void> }> = {
      id: 'test',
      setup: host => ({ state: { count: 0 }, actions: { async increment() { host.setState({ count: 1 }) } } }),
    }
    const client = createAuthClient({ baseUrl, plugins: { test: plugin } })
    const later = vi.fn()
    client.onPluginStateChange(() => { throw new Error('listener failed') })
    client.onPluginStateChange(later)
    await client.increment()
    expect(later).toHaveBeenCalledExactlyOnceWith({ count: 1 })
  })
})

describe('last used provider client', () => {
  const providerKey = 'gau:last-provider'
  const pendingKey = 'gau:last-provider:pending'

  function browser(cookie = '') {
    const document = { cookie }
    const storage = new Map<string, string>()
    vi.stubGlobal('document', document)
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    })
    return { document, storage }
  }

  function createClient(options?: Parameters<typeof lastUsedProviderClient>[0]) {
    return createAuthClient({ baseUrl, session: guest, plugins: { lastUsedProvider: lastUsedProviderClient(options) } })
  }

  it('starts with initial so hydration matches the server', () => {
    const { storage } = browser(`${LAST_PROVIDER_COOKIE_NAME}=github`)
    storage.set(providerKey, 'discord')
    expect(createClient({ initial: 'google' }).lastUsedProvider).toBe('google')
    expect(createClient({ initial: null }).lastUsedProvider).toBeNull()
  })

  it('without initial, prefers the readable cookie, then storage', () => {
    const { document, storage } = browser(`other=hidden;custom=%67ithub`)
    storage.set(providerKey, 'discord')
    expect(createClient({ cookieName: 'custom' }).lastUsedProvider).toBe('github')
    expect(createClient().lastUsedProvider).toBe('discord')
    document.cookie = `${LAST_PROVIDER_COOKIE_NAME}=%malformed`
    expect(createClient().lastUsedProvider).toBe('discord')
  })

  it('promotes a pending provider when a different user appears and keeps it after sign-out', async () => {
    const { storage } = browser()
    const client = createClient()
    const onState = vi.fn()
    client.onPluginStateChange(onState)
    await client.signIn('github', { navigate: false })
    expect(storage.get(pendingKey)).toMatch(/"provider":"github"/)
    expect(client.lastUsedProvider).toBeNull()
    client.setSession({ ...signedIn, providers: ['github'] })
    expect(client.lastUsedProvider).toBe('github')
    expect(storage.get(providerKey)).toBe('github')
    expect(storage.has(pendingKey)).toBe(false)
    await client.signIn('google', { navigate: false })
    client.setSession({ ...signedIn, providers: ['google', 'github'] })
    expect(client.lastUsedProvider).toBe('github')

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response())
      .mockResolvedValueOnce(Response.json(guest)))
    await client.signOut()
    expect(client.lastUsedProvider).toBe('github')
    expect(onState).toHaveBeenCalledExactlyOnceWith({ lastUsedProvider: 'github' })
  })

  it('prefers the cookie over a pending attempt and discards a provider that is not configured', async () => {
    const { document, storage } = browser()
    const client = createClient()
    await client.signIn('github', { navigate: false })
    document.cookie = `${LAST_PROVIDER_COOKIE_NAME}=google`
    client.setSession({ ...signedIn, providers: ['google', 'github'] })
    expect(client.lastUsedProvider).toBe('google')
    expect(storage.has(pendingKey)).toBe(false)
    client.setSession(guest)
    client.setSession({ ...signedIn, providers: ['github'] })
    expect(client.lastUsedProvider).toBeNull()
    expect(storage.has(providerKey)).toBe(false)
  })

  it('ignores expired pending attempts', () => {
    const { storage } = browser()
    storage.set(pendingKey, JSON.stringify({ provider: 'github', at: Date.now() - 10 * 60 * 1000 }))
    const client = createClient()
    client.setSession(signedIn)
    expect(client.lastUsedProvider).toBeNull()
    expect(storage.has(pendingKey)).toBe(false)
  })

  it('uses only initial on the server and survives unavailable browser storage', async () => {
    vi.stubGlobal('document', undefined)
    const getItem = vi.fn(() => 'github')
    vi.stubGlobal('localStorage', { getItem })
    expect(createClient().lastUsedProvider).toBeNull()
    expect(createClient({ initial: 'google' }).lastUsedProvider).toBe('google')
    expect(getItem).not.toHaveBeenCalled()
    vi.stubGlobal('localStorage', undefined)
    vi.stubGlobal('document', {
      get cookie() { throw new Error('Cookies unavailable') },
    })
    const client = createClient({ initial: 'discord' })
    await client.signIn('github', { navigate: false })
    client.setSession(signedIn)
    expect(client.lastUsedProvider).toBe('discord')
  })
})

describe('impersonation client', () => {
  it('posts with cookie credentials and refreshes after starting and ending impersonation', async () => {
    const impersonating = { ...signedIn, session: { sub: 'user', impersonatedBy: 'admin' } }
    const admin = userSession('admin')
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response())
      .mockResolvedValueOnce(Response.json(impersonating))
      .mockResolvedValueOnce(new Response())
      .mockResolvedValueOnce(Response.json(admin))
    vi.stubGlobal('fetch', fetch)
    const client = createAuthClient({ baseUrl, session: admin, plugins: { impersonation: impersonationClient() } })

    await client.startImpersonation('user', { reason: 'Support', ttl: 60 })
    expect(client.session).toEqual(impersonating)
    expect(isImpersonating(impersonating.session)).toBe(true)
    await client.endImpersonation()
    expect(client.session).toEqual(admin)
    expect(fetch.mock.calls).toEqual([
      [`${baseUrl}/impersonation/start`, {
        method: 'POST',
        credentials: 'include',
        headers: new Headers({ Accept: 'application/json', 'Content-Type': 'application/json' }),
        body: JSON.stringify({ userId: 'user', reason: 'Support', ttl: 60 }),
      }],
      [`${baseUrl}/session`, { credentials: 'include', headers: new Headers({ Accept: 'application/json' }) }],
      [`${baseUrl}/impersonation/end`, {
        method: 'POST', credentials: 'include', headers: new Headers({ Accept: 'application/json' }),
      }],
      [`${baseUrl}/session`, { credentials: 'include', headers: new Headers({ Accept: 'application/json' }) }],
    ])
  })

  it('does not refresh after an unsuccessful request', async () => {
    const fetch = vi.fn(async () => Response.json({
      error: { code: 'UNAUTHORIZED', message: 'No active impersonation session.' },
    }, { status: 401 }))
    vi.stubGlobal('fetch', fetch)
    const client = createAuthClient({ baseUrl, plugins: { impersonation: impersonationClient() } })
    await expect(client.endImpersonation()).rejects.toMatchObject({ code: 'UNAUTHORIZED', status: 401 })
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

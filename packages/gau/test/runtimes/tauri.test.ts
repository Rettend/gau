import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { guest as guestSession } from '../client/sessions'
import { ErrorCodes, GauClientError, createAuthClient } from '../../src/client/vanilla'
import { sessionTokenKey, sessionScope, bumpSessionGeneration } from '../../src/client/token'
import { createHandler } from '../../src'
import { isTauri } from '../../src/runtimes/tauri'
import * as tauriHelpers from '../../src/runtimes/tauri/flows'
import { setup } from '../handler'

vi.mock('esm-env', () => ({ BROWSER: true, DEV: false }))

const mockOnOpenUrl = vi.fn(async (_listener: (urls: string[]) => void) => () => {})
const mockGetCurrent = vi.fn(async (): Promise<string[] | null> => null)
vi.mock('@tauri-apps/plugin-deep-link', () => ({ onOpenUrl: mockOnOpenUrl, getCurrent: mockGetCurrent }))

const mockPlatform = vi.fn(() => 'windows')

const mockOpen = vi.fn()
vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: mockOpen,
}))

const localStorageMock = (() => {
  let store: Record<string, string> = {}
  return {
    getItem: (key: string) => store[key] || null,
    setItem: (key: string, value: string) => { store[key] = value.toString() },
    removeItem: (key: string) => { delete store[key] },
    clear: () => { store = {} },
  }
})()

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock })
Object.defineProperty(globalThis, 'document', {
  value: { cookie: '' },
  writable: true,
})

describe('tauri runtime helpers', () => {
  function setTauri(on: boolean) {
    if (on)
      globalThis.__TAURI_INTERNALS__ = {}
    else
      delete globalThis.__TAURI_INTERNALS__
  }

  beforeEach(() => {
    localStorageMock.clear()
    document.cookie = ''
    mockOpen.mockClear()
    mockOnOpenUrl.mockClear()
    mockGetCurrent.mockClear()

    // Mock window with crypto from global (setup.ts) or node:crypto
    vi.stubGlobal('window', {
      location: { origin: 'http://localhost:3000' },
      crypto: globalThis.crypto,
    })

    vi.stubGlobal('TextEncoder', TextEncoder)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    delete globalThis.__TAURI_INTERNALS__
  })

  describe('isTauri', () => {
    it('should be true when __TAURI_INTERNALS__ is present', () => {
      setTauri(true)
      expect(isTauri()).toBe(true)
    })

    it('should be false when not in a Tauri environment', () => {
      setTauri(false)
      expect(isTauri()).toBe(false)
    })
  })

  describe('with Tauri environment', () => {
    beforeEach(() => {
      setTauri(true)
    })

    describe('signInWithTauri', () => {
      it('should open the correct auth URL on desktop', async () => {
        mockPlatform.mockReturnValue('windows')
        const url = await tauriHelpers.signInWithTauri('github', 'http://localhost:3000/api/auth', 'gau')
        expect(mockOpen).toHaveBeenCalledWith(url)
        expect(mockOpen).toHaveBeenCalledWith(expect.stringMatching(/http:\/\/localhost:3000\/api\/auth\/github\?redirectTo=gau%3A%2F%2Foauth%2Fcallback%3Fstate%3D[\w-]+&code_challenge=.+/))
      })

      it('returns a prepared PKCE URL without opening it when navigation is disabled', async () => {
        const url = await tauriHelpers.signInWithTauri('github', 'https://server.com/api/auth', 'gau', undefined, { navigate: false })
        expect(new URL(url!).searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/)
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope('https://server.com/api/auth')}`)).toBeTruthy()
        expect(mockOpen).not.toHaveBeenCalled()
      })

      it('records one expiring attempt and sends its state with the callback', async () => {
        const url = await tauriHelpers.signInWithTauri('github', 'https://server.com/api/auth', 'gau', 'myapp://auth/done?tab=1', { navigate: false })
        const callback = new URL(new URL(url!).searchParams.get('redirectTo')!)
        expect(callback.searchParams.get('tab')).toBe('1')
        const attempt = JSON.parse(localStorage.getItem(`gau-signin-attempt:${sessionScope('https://server.com/api/auth')}`)!)
        expect(attempt).toMatchObject({ destination: 'myapp://auth/done', state: callback.searchParams.get('state') })
        expect(attempt.state).toMatch(/^[\w-]{32}$/)
        expect(attempt.expiresAt - Date.now()).toBeGreaterThan(9 * 60 * 1000)
        expect(attempt.expiresAt - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000)

        await tauriHelpers.signInWithTauri('github', 'https://server.com/api/auth', 'gau', undefined, { navigate: false })
        expect(JSON.parse(localStorage.getItem(`gau-signin-attempt:${sessionScope('https://server.com/api/auth')}`)!).state).not.toBe(attempt.state)
      })

      it('returns to the deep link when the redirect is a relative web path', async () => {
        const url = await tauriHelpers.signInWithTauri('github', 'https://server.com/api/auth', 'gau', '/dashboard', { navigate: false })
        expect(new URL(url!).searchParams.get('redirectTo')).toMatch(/^gau:\/\/oauth\/callback\?state=[\w-]{32}$/)
        expect(JSON.parse(localStorage.getItem(`gau-signin-attempt:${sessionScope('https://server.com/api/auth')}`)!).destination).toBe('gau://oauth/callback')

        const client = createAuthClient({ baseUrl: 'https://server.com/api/auth', scheme: 'gau' })
        const fromClient = await client.signIn('github', { redirectTo: '/dashboard', navigate: false })
        expect(new URL(fromClient).searchParams.get('redirectTo')).toMatch(/^gau:\/\/oauth\/callback\?state=/)
      })

      it('still requires a scheme when the redirect is a relative web path', async () => {
        await expect(tauriHelpers.signInWithTauri('github', 'https://server.com/api/auth', undefined, '/dashboard', { navigate: false }))
          .rejects.toMatchObject({ code: ErrorCodes.INVALID_REQUEST, message: 'Set "scheme" to your app\'s deep-link scheme, for example "myapp".' })
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope('https://server.com/api/auth')}`)).toBeNull()
      })

      it('rejects a scheme that does not make a valid deep link without starting an attempt', async () => {
        await expect(tauriHelpers.signInWithTauri('github', 'https://server.com/api/auth', 'my app', undefined, { navigate: false }))
          .rejects.toMatchObject({ code: ErrorCodes.INVALID_REQUEST })
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope('https://server.com/api/auth')}`)).toBeNull()
      })

      it('forgets the attempt when opening the browser fails', async () => {
        mockOpen.mockRejectedValueOnce(new Error('browser failed'))
        await expect(tauriHelpers.signInWithTauri('github', 'https://server.com/api/auth', 'gau')).rejects.toMatchObject({
          code: ErrorCodes.CLIENT_FLOW_FAILED,
        })
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope('https://server.com/api/auth')}`)).toBeNull()
      })

      it('should default to scheme redirect when override omitted', async () => {
        mockPlatform.mockReturnValue('windows')
        await tauriHelpers.signInWithTauri('google', 'http://localhost:3000/api/auth', 'gau', undefined)
        expect(mockOpen).toHaveBeenCalledWith(expect.stringMatching(/http:\/\/localhost:3000\/api\/auth\/google\?redirectTo=gau%3A%2F%2Foauth%2Fcallback%3Fstate%3D[\w-]+&code_challenge=.+/))
      })

      it('should use redirectOverride if provided', async () => {
        mockPlatform.mockReturnValue('windows')
        await tauriHelpers.signInWithTauri('github', 'http://localhost:3000/api/auth', 'gau', 'myapp://custom')
        expect(mockOpen).toHaveBeenCalledWith(expect.stringMatching(/http:\/\/localhost:3000\/api\/auth\/github\?redirectTo=myapp%3A%2F%2Fcustom%3Fstate%3D[\w-]+&code_challenge=.+/))
      })

      it('should use custom scheme for redirect on mobile platforms', async () => {
        mockPlatform.mockReturnValue('android')
        await tauriHelpers.signInWithTauri('google', 'https://server.com/api/auth', 'gau')
        expect(mockOpen).toHaveBeenCalledWith(expect.stringMatching(/https:\/\/server.com\/api\/auth\/google\?redirectTo=gau%3A%2F%2Foauth%2Fcallback%3Fstate%3D[\w-]+&code_challenge=.+/))
      })

      it('requires a scheme unless the redirect is given', async () => {
        const message = 'Set "scheme" to your app\'s deep-link scheme, for example "myapp".'
        await expect(tauriHelpers.signInWithTauri('github', 'https://server.com/api/auth', undefined))
          .rejects.toMatchObject({ code: ErrorCodes.INVALID_REQUEST, message })
        await expect(createAuthClient({ baseUrl: 'https://server.com/api/auth' }).signIn('github'))
          .rejects.toMatchObject({ code: ErrorCodes.INVALID_REQUEST, message })
        localStorageMock.setItem(sessionTokenKey('https://server.com/api/auth'), 'test-session-token')
        await expect(tauriHelpers.linkAccountWithTauri('github', 'https://server.com/api/auth', ''))
          .rejects.toMatchObject({ code: ErrorCodes.INVALID_REQUEST, message })
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope('https://server.com/api/auth')}`)).toBeNull()
        expect(localStorage.getItem(`gau-link-attempt:${sessionScope('https://server.com/api/auth')}`)).toBeNull()
        expect(mockOpen).not.toHaveBeenCalled()

        const url = await tauriHelpers.signInWithTauri('github', 'https://server.com/api/auth', undefined, 'myapp://done', { navigate: false })
        expect(new URL(url!).searchParams.get('redirectTo')).toMatch(/^myapp:\/\/done\?state=/)
      })

      it('starts OAuth with a custom deep link only when the server allows its scheme', async () => {
        const { auth } = setup()
        const handler = createHandler(auth)
        await tauriHelpers.signInWithTauri('mock', 'https://server.com/api/auth', 'myapp')
        const [target] = mockOpen.mock.calls[0]!
        const rejected = await handler(new Request(target))
        expect(rejected.status).toBe(400)
        expect(await rejected.text()).toContain('INVALID_REDIRECT_URL')

        const allowed = setup({ redirectSchemes: ['myapp:'] })
        const accepted = await createHandler(allowed.auth)(new Request(target))
        expect(accepted.status).toBe(302)
        expect(accepted.headers.get('Location')).toBe('https://provider.com/auth')
      })
    })

    describe('linkAccountWithTauri', () => {
      beforeEach(() => {
        vi.stubGlobal('fetch', vi.fn(async (input: string) => {
          const url = new URL(input)
          return Response.json({ url: `${url.origin}${url.pathname}?link_code=handoff` })
        }))
      })
      it('returns a native link without opening it and uses the client’s custom token store', async () => {
        const baseUrl = 'https://server.com/api/auth'
        const tokenStore = { getItem: vi.fn(() => 'native-token'), setItem: vi.fn(), removeItem: vi.fn() }
        const client = createAuthClient({ baseUrl, scheme: 'gau', tokenStore })
        expect(await client.linkAccount('github', { navigate: false })).toBe(`${baseUrl}/link/github?link_code=handoff`)
        expect(tokenStore.getItem).toHaveBeenCalledWith(sessionTokenKey(baseUrl))
        expect(mockOpen).not.toHaveBeenCalled()
        expect(localStorage.getItem(`gau-link-attempt:${sessionScope(baseUrl)}`)).toBeTruthy()
      })

      it.each(['sign-out', 'account switch'])('drops a handoff returned after %s', async (action) => {
        const baseUrl = 'https://server.com/api/auth'
        const client = createAuthClient({ baseUrl, scheme: 'gau' })
        localStorage.setItem(sessionTokenKey(baseUrl), 'original')
        const pending = Promise.withResolvers<Response>()
        vi.mocked(fetch).mockImplementationOnce(() => pending.promise)
        const link = client.linkAccount('github')
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
        vi.mocked(fetch).mockImplementation(async () => Response.json(guestSession()))
        if (action === 'sign-out') await client.signOut()
        else await client.applySessionToken('another')
        pending.resolve(Response.json({ url: `${baseUrl}/link/github?link_code=stale` }))
        await expect(link).rejects.toMatchObject({ code: 'INVALID_PROOF' })
        expect(mockOpen).not.toHaveBeenCalled()
        expect(localStorage.getItem(`gau-link-attempt:${sessionScope(baseUrl)}`)).toBeNull()
      })

      it('should not open URL if session token is missing', async () => {
        const action = tauriHelpers.linkAccountWithTauri('github', 'http://localhost:3000/api/auth', 'gau')
        await expect(action).rejects.toBeInstanceOf(GauClientError)
        await expect(action).rejects.toMatchObject({ code: ErrorCodes.UNAUTHORIZED })
        expect(mockOpen).not.toHaveBeenCalled()
      })

      it('should open the correct link URL on desktop', async () => {
        localStorageMock.setItem(sessionTokenKey('/api/auth'), 'test-session-token')
        mockPlatform.mockReturnValue('windows')
        await tauriHelpers.linkAccountWithTauri('github', 'http://localhost:3000/api/auth', 'gau')
        const expectedUrl = 'http://localhost:3000/api/auth/link/github?link_code=handoff'
        expect(mockOpen).toHaveBeenCalledWith(expectedUrl)
        expect(fetch).toHaveBeenCalledWith(expect.stringContaining('code_challenge='), {
          credentials: 'omit', headers: new Headers({ Accept: 'application/json', Authorization: 'Bearer test-session-token' }),
        })
        const request = new URL(vi.mocked(fetch).mock.calls[0]![0] as string)
        const callback = new URL(request.searchParams.get('redirectTo')!)
        const attempt = JSON.parse(localStorage.getItem(`gau-link-attempt:${sessionScope('/api/auth')}`)!)
        expect(callback.href).toBe(`gau://oauth/callback?state=${attempt.state}`)
        expect(attempt).toMatchObject({ provider: 'github', destination: 'gau://oauth/callback' })
        expect(request.searchParams.get('redirect')).toBe('false')
        expect(request.searchParams.has('token')).toBe(false)
      })

      it('should default to scheme redirect when override omitted', async () => {
        localStorageMock.setItem(sessionTokenKey('/api/auth'), 'test-session-token')
        mockPlatform.mockReturnValue('windows')
        await tauriHelpers.linkAccountWithTauri('google', 'http://localhost:3000/api/auth', 'gau', undefined)
        const expectedUrl = 'http://localhost:3000/api/auth/link/google?link_code=handoff'
        expect(mockOpen).toHaveBeenCalledWith(expectedUrl)
      })

      it('returns a link to the deep link when the redirect is a relative web path', async () => {
        localStorageMock.setItem(sessionTokenKey('/api/auth'), 'test-session-token')
        await tauriHelpers.linkAccountWithTauri('github', 'http://localhost:3000/api/auth', 'gau', '/settings')
        expect(new URL(vi.mocked(fetch).mock.calls[0]![0] as string).searchParams.get('redirectTo')).toMatch(/^gau:\/\/oauth\/callback\?state=[\w-]{32}$/)
        expect(JSON.parse(localStorage.getItem(`gau-link-attempt:${sessionScope('/api/auth')}`)!).destination).toBe('gau://oauth/callback')
      })

      it('should use redirectOverride if provided', async () => {
        localStorageMock.setItem(sessionTokenKey('/api/auth'), 'test-session-token')
        mockPlatform.mockReturnValue('windows')
        await tauriHelpers.linkAccountWithTauri('github', 'http://localhost:3000/api/auth', 'gau', 'myapp://custom')
        const expectedUrl = 'http://localhost:3000/api/auth/link/github?link_code=handoff'
        expect(mockOpen).toHaveBeenCalledWith(expectedUrl)
        expect(new URL(vi.mocked(fetch).mock.calls[0]![0] as string).searchParams.get('redirectTo')).toMatch(/^myapp:\/\/custom\?state=[\w-]{32}$/)
      })

      it('should use custom scheme for redirect on mobile platforms', async () => {
        localStorageMock.setItem(sessionTokenKey('https://server.com/api/auth'), 'test-session-token')
        mockPlatform.mockReturnValue('android')
        await tauriHelpers.linkAccountWithTauri('google', 'https://server.com/api/auth', 'gau')
        const expectedUrl = 'https://server.com/api/auth/link/google?link_code=handoff'
        expect(mockOpen).toHaveBeenCalledWith(expectedUrl)
      })

      it('links a provider configured under its own ID and sends a challenge without keeping a verifier', async () => {
        localStorageMock.setItem(sessionTokenKey('https://server.com/api/auth'), 'test-session-token')
        await tauriHelpers.linkAccountWithTauri('xbox', 'https://server.com/api/auth', 'gau')
        const url = new URL(vi.mocked(fetch).mock.calls[0]![0] as string)
        expect(url.pathname).toBe('/api/auth/link/xbox')
        expect(url.searchParams.has('profile')).toBe(false)
        // Links issue no code, so nothing needs the verifier later.
        expect(url.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/)
        expect(localStorage.getItem('gau-pkce-verifier')).toBeNull()
        expect(JSON.parse(localStorage.getItem(`gau-link-attempt:${sessionScope('https://server.com/api/auth')}`)!)).not.toHaveProperty('verifier')
      })

      it.each(['http', 'missing', 'foreign', 'path', 'no-code'])('does not open invalid link handoffs (%s)', async (failure) => {
        localStorageMock.setItem(sessionTokenKey('https://server.com/api/auth'), 'test-session-token')
        vi.stubGlobal('fetch', vi.fn(async () => failure === 'http'
          ? new Response('', { status: 401 })
          : Response.json({ url: failure === 'missing' ? undefined : failure === 'foreign' ? 'https://evil.example/api/auth/link/steam?link_code=x' : failure === 'path' ? 'https://server.com/other?link_code=x' : 'https://server.com/api/auth/link/steam' })))
        await expect(tauriHelpers.linkAccountWithTauri('steam', 'https://server.com/api/auth', 'gau')).rejects.toThrow()
        expect(mockOpen).not.toHaveBeenCalled()
        expect(localStorage.getItem(`gau-link-attempt:${sessionScope('https://server.com/api/auth')}`)).toBeNull()
      })

      it('forgets the pending link when opening the browser fails', async () => {
        localStorageMock.setItem(sessionTokenKey('https://server.com/api/auth'), 'test-session-token')
        mockOpen.mockRejectedValueOnce(new Error('browser failed'))
        await expect(tauriHelpers.linkAccountWithTauri('steam', 'https://server.com/api/auth', 'gau')).rejects.toMatchObject({
          code: ErrorCodes.CLIENT_FLOW_FAILED,
        })
        expect(localStorage.getItem(`gau-link-attempt:${sessionScope('https://server.com/api/auth')}`)).toBeNull()
      })
    })

    describe('setupTauriListener', () => {
      it('surfaces listener startup failures on the client', async () => {
        mockOnOpenUrl.mockRejectedValueOnce(new Error('private event failure'))
        const client = createAuthClient({ baseUrl: '/api/auth', scheme: 'gau' })
        const report = vi.fn()
        client.onSessionError(report)
        await expect(client.startTauriBridge()).rejects.toMatchObject({ code: 'CLIENT_FLOW_FAILED' })
        expect(client.sessionError).toBeInstanceOf(GauClientError)
        expect(report).toHaveBeenCalledWith(client.sessionError)
        vi.stubGlobal('fetch', vi.fn(async () => Response.json(guestSession())))
        await client.refreshSession()
        expect(client.sessionError).toBeInstanceOf(GauClientError)
        const cleanup = await client.startTauriBridge()
        expect(client.sessionError).toBeNull()
        cleanup?.()
      })

      it('passes on the link that started the app and the links opened later', async () => {
        const unlisten = vi.fn()
        mockOnOpenUrl.mockResolvedValueOnce(unlisten)
        mockGetCurrent.mockResolvedValueOnce(['gau://cold'])
        const handler = vi.fn(async () => {})

        await expect(tauriHelpers.setupTauriListener(handler)).resolves.toBe(unlisten)
        mockOnOpenUrl.mock.calls[0]![0](['gau://warm'])

        expect(handler.mock.calls).toEqual([['gau://cold'], ['gau://warm']])
        expect(unlisten).not.toHaveBeenCalled()
      })

      it('stops listening when the link that started the app cannot be read', async () => {
        const unlisten = vi.fn()
        mockOnOpenUrl.mockResolvedValueOnce(unlisten)
        mockGetCurrent.mockRejectedValueOnce(new Error('private plugin failure'))

        await expect(tauriHelpers.setupTauriListener(vi.fn())).rejects.toMatchObject({ code: ErrorCodes.CLIENT_FLOW_FAILED })
        expect(unlisten).toHaveBeenCalledOnce()
      })
    })

    describe('relative baseUrl resolution', () => {
      beforeEach(() => {
        // Update window.location without removing crypto
        Object.defineProperty(window, 'location', {
          value: { origin: 'http://localhost:4444' },
          writable: true,
        })
      })

      it('signInWithTauri resolves relative baseUrl against window.location.origin', async () => {
        mockPlatform.mockReturnValue('windows')
        await tauriHelpers.signInWithTauri('github', '/api/auth', 'gau')
        expect(mockOpen).toHaveBeenCalledWith(expect.stringMatching(/http:\/\/localhost:4444\/api\/auth\/github\?redirectTo=gau%3A%2F%2Foauth%2Fcallback%3Fstate%3D[\w-]+&code_challenge=.+/))
      })

      it('linkAccountWithTauri resolves relative baseUrl and keeps tokens out of browser URLs', async () => {
        localStorageMock.setItem(sessionTokenKey('/api/auth'), 'test-session-token')
        mockPlatform.mockReturnValue('windows')
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ url: 'http://localhost:4444/api/auth/link/google?link_code=handoff' })))
        await tauriHelpers.linkAccountWithTauri('google', '/api/auth', 'gau')
        expect(mockOpen).toHaveBeenCalledWith('http://localhost:4444/api/auth/link/google?link_code=handoff')
        expect(fetch).toHaveBeenCalledWith(expect.stringContaining('http://localhost:4444/api/auth/link/google?'), {
          credentials: 'omit', headers: new Headers({ Accept: 'application/json', Authorization: 'Bearer test-session-token' }),
        })
      })
    })

    describe('handleTauriDeepLink', () => {
      const base = 'http://localhost:3000'
      const stubExchange = () => vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ token: 'session-token' })))

      // Starts a real sign-in so the pending attempt has the shape the app creates.
      async function startSignIn(redirect?: string) {
        const url = await tauriHelpers.signInWithTauri('github', base, 'gau', redirect, { navigate: false })
        const callback = new URL(new URL(url!).searchParams.get('redirectTo')!)
        return (params: Record<string, string> = {}) => {
          const next = new URL(callback)
          for (const [key, value] of Object.entries(params)) next.searchParams.set(key, value)
          return next.href
        }
      }

      it('exchanges the code for a token when the deep link matches the attempt', async () => {
        const onToken = vi.fn()
        const returned = await startSignIn()
        await tauriHelpers.handleTauriDeepLink(returned({ code: 'auth-code' }), `${base}/other`, onToken)
        expect(onToken).not.toHaveBeenCalled()
        const { verifier } = JSON.parse(localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`)!)
        stubExchange()

        await tauriHelpers.handleTauriDeepLink(returned({ code: 'auth-code' }), base, onToken)

        expect(globalThis.fetch).toHaveBeenCalledWith('http://localhost:3000/token', {
          method: 'POST',
          credentials: 'omit',
          headers: new Headers({ Accept: 'application/json', 'Content-Type': 'application/json' }),
          body: JSON.stringify({ code: 'auth-code', codeVerifier: verifier }),
        })
        expect(onToken).toHaveBeenCalledWith('session-token')
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`)).toBeNull()
      })

      it('accepts an https or http callback on the exact host and path', async () => {
        const onToken = vi.fn()
        const returned = await startSignIn('http://localhost:3000/oauth/done')
        stubExchange()
        await tauriHelpers.handleTauriDeepLink(returned({ code: 'auth-code' }), base, onToken)
        expect(onToken).toHaveBeenCalledWith('session-token')
      })

      it.each([
        ['another scheme', (u: URL) => { u.protocol = 'other:' }],
        ['another host', (u: URL) => { u.host = 'elsewhere' }],
        ['another path', (u: URL) => { u.pathname = '/other' }],
        ['no state', (u: URL) => { u.searchParams.delete('state') }],
        ['the wrong state', (u: URL) => { u.searchParams.set('state', 'guess') }],
        ['a repeated state', (u: URL) => { u.searchParams.append('state', 'guess') }],
      ])('ignores a deep link with %s and keeps the attempt pending', async (_name, change) => {
        const onToken = vi.fn()
        const returned = await startSignIn()
        const pending = localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`)
        stubExchange()

        const unrelated = new URL(returned({ code: 'attacker-code' }))
        change(unrelated)
        await tauriHelpers.handleTauriDeepLink(unrelated.href, base, onToken)
        await tauriHelpers.handleTauriDeepLink(unrelated.href.replace('code=', 'error=').replace('attacker-code', 'access_denied'), base, onToken)

        expect(globalThis.fetch).not.toHaveBeenCalled()
        expect(onToken).not.toHaveBeenCalled()
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`)).toBe(pending)

        await tauriHelpers.handleTauriDeepLink(returned({ code: 'auth-code' }), base, onToken)
        expect(onToken).toHaveBeenCalledWith('session-token')
      })

      it('ignores values that are not URLs and links without a code or error', async () => {
        const onToken = vi.fn()
        const returned = await startSignIn()
        const pending = localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`)
        stubExchange()
        await tauriHelpers.handleTauriDeepLink('not a url', base, onToken)
        await tauriHelpers.handleTauriDeepLink(returned(), base, onToken)
        expect(globalThis.fetch).not.toHaveBeenCalled()
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`)).toBe(pending)
      })

      it('ignores a deep link delivered again after the attempt finished', async () => {
        const onToken = vi.fn()
        const returned = await startSignIn()
        stubExchange()
        await tauriHelpers.handleTauriDeepLink(returned({ code: 'auth-code' }), base, onToken)
        await tauriHelpers.handleTauriDeepLink(returned({ code: 'auth-code' }), base, onToken)
        expect(globalThis.fetch).toHaveBeenCalledOnce()
        expect(onToken).toHaveBeenCalledOnce()
      })

      it('ignores a deep link after the attempt expired', async () => {
        const onToken = vi.fn()
        const returned = await startSignIn()
        stubExchange()
        const now = Date.now()
        vi.spyOn(Date, 'now').mockReturnValue(now + 60 * 60 * 1000 + 1)
        await tauriHelpers.handleTauriDeepLink(returned({ code: 'auth-code' }), base, onToken)
        expect(globalThis.fetch).not.toHaveBeenCalled()
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`)).toBeNull()
      })

      it.each([
        ['access_denied', ErrorCodes.OAUTH_CANCELLED],
        ['CSRF_INVALID', ErrorCodes.CSRF_INVALID],
        ['something_else', ErrorCodes.CLIENT_FLOW_FAILED],
      ])('ends the attempt and rejects when the callback reports error=%s', async (reported, code) => {
        const onToken = vi.fn()
        const returned = await startSignIn()
        stubExchange()
        const failed = tauriHelpers.handleTauriDeepLink(returned({ error: reported }), base, onToken)
        await expect(failed).rejects.toBeInstanceOf(GauClientError)
        await expect(failed).rejects.toMatchObject({ code })
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`)).toBeNull()
        expect(globalThis.fetch).not.toHaveBeenCalled()
        expect(onToken).not.toHaveBeenCalled()
      })

      it('does not install a session when sign-out cleared the attempt', async () => {
        const onToken = vi.fn()
        const returned = await startSignIn()
        tauriHelpers.clearTauriSignIn(base)
        stubExchange()
        await tauriHelpers.handleTauriDeepLink(returned({ code: 'auth-code' }), base, onToken)
        expect(globalThis.fetch).not.toHaveBeenCalled()
        expect(onToken).not.toHaveBeenCalled()
      })

      it.each(['sign-out', 'another sign-in'])('does not install a session from an authentic callback that arrives after %s', async (action) => {
        const onToken = vi.fn()
        const returned = await startSignIn()
        const pending = localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`)!
        // Sign-out and sign-in completion both advance the session generation.
        if (action === 'sign-out') tauriHelpers.clearTauriSignIn(base)
        bumpSessionGeneration(sessionScope(base))
        // Even if the attempt survived, a callback from before the change is stale.
        localStorageMock.setItem(`gau-signin-attempt:${sessionScope(base)}`, pending)
        stubExchange()
        await tauriHelpers.handleTauriDeepLink(returned({ code: 'auth-code' }), base, onToken)
        expect(globalThis.fetch).toHaveBeenCalledOnce()
        expect(onToken).not.toHaveBeenCalled()
      })

      it('clears a pending attempt when the client signs out', async () => {
        await startSignIn()
        vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/signout')
          ? new Response()
          : Response.json(guestSession())))
        await createAuthClient({ baseUrl: base }).signOut()
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`)).toBeNull()
      })

      it.each(['UNAUTHORIZED', 'NETWORK_ERROR'] as const)('throws a typed error when token exchange fails with %s', async (code) => {
        const returned = await startSignIn()
        const fetch = vi.fn()
        if (code === 'UNAUTHORIZED')
          fetch.mockResolvedValue(Response.json({ error: { code, message: 'Unauthorized' } }, { status: 401 }))
        else
          fetch.mockRejectedValue(new Error('private details'))
        vi.stubGlobal('fetch', fetch)
        const onToken = vi.fn()
        const exchange = tauriHelpers.handleTauriDeepLink(returned({ code: 'auth-code' }), base, onToken)
        await expect(exchange).rejects.toBeInstanceOf(GauClientError)
        await expect(exchange).rejects.toMatchObject({ code, status: code === 'UNAUTHORIZED' ? 401 : undefined })
        expect(onToken).not.toHaveBeenCalled()
        // Only an answer from the server ends the attempt.
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`) === null).toBe(code === 'UNAUTHORIZED')
      })

      it('completes when the link arrives again after a network failure', async () => {
        const onToken = vi.fn()
        const returned = await startSignIn()
        const url = returned({ code: 'auth-code' })
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
        await expect(tauriHelpers.handleTauriDeepLink(url, base, onToken)).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
        stubExchange()
        await tauriHelpers.handleTauriDeepLink(url, base, onToken)
        expect(onToken).toHaveBeenCalledExactlyOnceWith('session-token')
      })

      it('exchanges once when the same link arrives twice at once', async () => {
        const onToken = vi.fn()
        const returned = await startSignIn()
        const url = returned({ code: 'auth-code' })
        stubExchange()
        await Promise.all([
          tauriHelpers.handleTauriDeepLink(url, base, onToken),
          tauriHelpers.handleTauriDeepLink(url, base, onToken),
        ])
        expect(globalThis.fetch).toHaveBeenCalledOnce()
        expect(onToken).toHaveBeenCalledOnce()
      })

      it('awaits asynchronous token handlers', async () => {
        let resolveToken!: () => void
        const onToken = vi.fn().mockImplementation(() => new Promise<void>((resolve) => {
          resolveToken = resolve
        }))
        const returned = await startSignIn()
        stubExchange()

        let settled = false
        const pending = tauriHelpers
          .handleTauriDeepLink(returned({ code: 'auth-code' }), base, onToken)
          .then(() => { settled = true })
        await vi.waitFor(() => expect(onToken).toHaveBeenCalledWith('session-token'))
        expect(settled).toBe(false)

        resolveToken()
        await pending
        expect(settled).toBe(true)
      })
    })

    describe('finished links', () => {
      const base = 'http://localhost:3000/api/auth'

      // Starts a real link so the pending attempt has the shape the app creates.
      async function startLink(provider = 'github') {
        localStorageMock.setItem(sessionTokenKey(base), 'test-session-token')
        const fetch = vi.fn(async (input: string) => {
          const url = new URL(input)
          return Response.json({ url: `${url.origin}${url.pathname}?link_code=handoff` })
        })
        vi.stubGlobal('fetch', fetch)
        await tauriHelpers.linkAccountWithTauri(provider, base, 'gau')
        const callback = new URL(new URL(fetch.mock.calls[0]![0]).searchParams.get('redirectTo')!)
        fetch.mockClear()
        return (params: [string, string][] = []) => {
          const next = new URL(callback)
          for (const [key, value] of params) next.searchParams.append(key, value)
          return next.href
        }
      }

      it('reports linked=<provider> for the started link without a sign-in attempt or exchange', async () => {
        const onToken = vi.fn()
        const onLinked = vi.fn()
        const returned = await startLink()
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`)).toBeNull()

        await tauriHelpers.handleTauriDeepLink(returned([['linked', 'github']]), base, onToken, onLinked)
        await tauriHelpers.handleTauriDeepLink(returned([['linked', 'github']]), base, onToken, onLinked)

        expect(onLinked).toHaveBeenCalledExactlyOnceWith('github')
        expect(onToken).not.toHaveBeenCalled()
        expect(globalThis.fetch).not.toHaveBeenCalled()
        expect(localStorage.getItem(`gau-link-attempt:${sessionScope(base)}`)).toBeNull()
      })

      it.each([
        ['another provider', [['linked', 'discord']]],
        ['a session code', [['linked', 'github'], ['code', 'attacker-code']]],
        ['a repeated provider', [['linked', 'github'], ['linked', 'github']]],
        ['an error and a provider', [['linked', 'github'], ['error', 'access_denied']]],
      ] as [string, [string, string][]][])('ignores a link callback with %s and keeps the link pending', async (_name, params) => {
        const onLinked = vi.fn()
        const returned = await startLink()
        const pending = localStorage.getItem(`gau-link-attempt:${sessionScope(base)}`)
        await tauriHelpers.handleTauriDeepLink(returned(params), base, vi.fn(), onLinked)
        expect(onLinked).not.toHaveBeenCalled()
        expect(localStorage.getItem(`gau-link-attempt:${sessionScope(base)}`)).toBe(pending)
      })

      it.each([
        ['another path', (u: URL) => { u.pathname = '/other' }],
        ['the wrong state', (u: URL) => { u.searchParams.set('state', 'guess') }],
        ['no state', (u: URL) => { u.searchParams.delete('state') }],
      ])('ignores linked=<provider> with %s', async (_name, change) => {
        const onLinked = vi.fn()
        const returned = await startLink()
        const pending = localStorage.getItem(`gau-link-attempt:${sessionScope(base)}`)
        const unrelated = new URL(returned([['linked', 'github']]))
        change(unrelated)
        await tauriHelpers.handleTauriDeepLink(unrelated.href, base, vi.fn(), onLinked)
        await tauriHelpers.handleTauriDeepLink('gau://oauth/callback?linked=github', base, vi.fn(), onLinked)
        expect(onLinked).not.toHaveBeenCalled()
        expect(localStorage.getItem(`gau-link-attempt:${sessionScope(base)}`)).toBe(pending)
      })

      it('ignores linked=<provider> when no link was started', async () => {
        const onLinked = vi.fn()
        await tauriHelpers.handleTauriDeepLink('gau://oauth/callback?state=any&linked=github', base, vi.fn(), onLinked)
        expect(onLinked).not.toHaveBeenCalled()
      })

      it('ends the link and rejects when the callback reports an error', async () => {
        const onLinked = vi.fn()
        const returned = await startLink()
        const failed = tauriHelpers.handleTauriDeepLink(returned([['error', 'LINKING_NOT_ALLOWED']]), base, vi.fn(), onLinked)
        await expect(failed).rejects.toMatchObject({ code: ErrorCodes.LINKING_NOT_ALLOWED })
        expect(onLinked).not.toHaveBeenCalled()
        expect(localStorage.getItem(`gau-link-attempt:${sessionScope(base)}`)).toBeNull()
      })

      it('does not report a link after sign-out cleared it or the session changed', async () => {
        const onLinked = vi.fn()
        let returned = await startLink()
        tauriHelpers.clearTauriLink(base)
        await tauriHelpers.handleTauriDeepLink(returned([['linked', 'github']]), base, vi.fn(), onLinked)

        returned = await startLink()
        bumpSessionGeneration(sessionScope(base))
        await tauriHelpers.handleTauriDeepLink(returned([['linked', 'github']]), base, vi.fn(), onLinked)
        expect(onLinked).not.toHaveBeenCalled()
        expect(localStorage.getItem(`gau-link-attempt:${sessionScope(base)}`)).toBeNull()
      })

      it('clears a pending link when the client signs out', async () => {
        await startLink()
        vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/signout')
          ? new Response()
          : Response.json(guestSession())))
        await createAuthClient({ baseUrl: base }).signOut()
        expect(localStorage.getItem(`gau-link-attempt:${sessionScope(base)}`)).toBeNull()
      })

      it('keeps a pending sign-in when a link finishes, and the reverse', async () => {
        const signIn = await tauriHelpers.signInWithTauri('github', base, 'gau', undefined, { navigate: false })
        const signInCallback = new URL(new URL(signIn!).searchParams.get('redirectTo')!)
        const returned = await startLink()
        const onLinked = vi.fn()
        await tauriHelpers.handleTauriDeepLink(returned([['linked', 'github']]), base, vi.fn(), onLinked)
        expect(onLinked).toHaveBeenCalledOnce()
        expect(localStorage.getItem(`gau-signin-attempt:${sessionScope(base)}`)).not.toBeNull()

        await startLink()
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ token: 'session-token' })))
        signInCallback.searchParams.set('code', 'auth-code')
        const onToken = vi.fn()
        await tauriHelpers.handleTauriDeepLink(signInCallback.href, base, onToken, onLinked)
        expect(onToken).toHaveBeenCalledWith('session-token')
        expect(localStorage.getItem(`gau-link-attempt:${sessionScope(base)}`)).not.toBeNull()
      })
    })
  })

  describe('without Tauri environment', () => {
    beforeEach(() => {
      delete globalThis.__TAURI_INTERNALS__
    })

    it('signInWithTauri should not do anything', async () => {
      await tauriHelpers.signInWithTauri('github', 'http://localhost:3000', undefined)
      expect(mockOpen).not.toHaveBeenCalled()
    })

    it('setupTauriListener should not do anything', async () => {
      await tauriHelpers.setupTauriListener(vi.fn())
      expect(mockOnOpenUrl).not.toHaveBeenCalled()
      expect(mockGetCurrent).not.toHaveBeenCalled()
    })
  })
})

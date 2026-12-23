import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { createMarkoAuth } from '../../src/client/marko'
import { sessionTokenKey, SESSION_TOKEN_KEY } from '../../src/client/token'
import { createAuthClient, GauClientError } from '../../src/client/vanilla'
import { guest as guestSession, signedIn } from './sessions'

vi.mock('esm-env', () => ({ BROWSER: true, DEV: false }))

const baseUrl = 'https://app.test/api/auth'
const guest = guestSession(['github'])
const account = signedIn('alice', ['github'])

function storage() {
  const values = new Map<string, string>()
  return {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { values.set(key, value) }),
    removeItem: vi.fn((key: string) => { values.delete(key) }),
  }
}

beforeEach(() => {
  vi.stubGlobal('localStorage', storage())
  vi.stubGlobal('window', {
    location: new URL('https://app.test/settings'),
    document: { baseURI: 'https://other.test/' },
    sessionStorage: storage(),
    crypto: globalThis.crypto,
  })
  vi.stubGlobal('fetch', vi.fn(async (input, init) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/link/github')) return Response.json({ url: 'https://provider.test/' })
    if (!url.pathname.endsWith('/session')) return new Response()
    const token = new Headers(init.headers).get('Authorization')
    return Response.json(token === 'Bearer alice-token' ? account : guest)
  }))
})

afterEach(() => vi.unstubAllGlobals())

it('pins the auth base to the page and isolates bearer tokens by origin, mount and strategy', async () => {
  localStorage.setItem(SESSION_TOKEN_KEY, 'unscoped')
  const alice = createAuthClient({ baseUrl: '/api/auth/', strategy: 'token' })
  expect(alice.baseUrl).toBe(baseUrl)
  await alice.applySessionToken('alice-token')
  expect(alice.session.user?.id).toBe('alice')
  expect(vi.mocked(fetch).mock.calls[0]![0]).toBe(`${baseUrl}/session`)
  expect((await createAuthClient({ baseUrl: 'https://APP.test:443/api/auth', strategy: 'token' }).refreshSession()).user?.id).toBe('alice')
  for (const other of ['https://other.test/api/auth', '/second/auth']) {
    const client = createAuthClient({ baseUrl: other, strategy: 'token' })
    expect((await client.refreshSession()).user).toBeNull()
    await client.signOut()
  }
  expect(localStorage.getItem(sessionTokenKey(baseUrl))).toBe('alice-token')
  expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBe('unscoped')

  const cookie = createAuthClient({ baseUrl: '/api/auth', tokenStore: storage() })
  const fetchMock = vi.mocked(fetch)
  fetchMock.mockClear()
  await cookie.refreshSession()
  await cookie.fetch(`${baseUrl}/data`)
  await cookie.linkAccount('github', { navigate: false })
  await cookie.unlinkAccount('github')
  await cookie.signOut({ everywhere: true })
  expect(fetchMock.mock.calls.some(([url]) => url === `${baseUrl}/signout?everywhere=true`)).toBe(true)
  for (const [url, init] of fetchMock.mock.calls) {
    expect(String(url).startsWith(baseUrl)).toBe(true)
    expect(init?.credentials).toBe('include')
    expect(new Headers(init?.headers).has('Authorization')).toBe(false)
  }
  expect(cookie.tokenStore?.getItem).not.toHaveBeenCalled()
  await expect(cookie.applySessionToken('other')).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  expect(localStorage.getItem(sessionTokenKey(baseUrl))).toBe('alice-token')
})

it('sends cookies to an auth server on another origin', async () => {
  const client = createAuthClient({ baseUrl: 'https://auth.test/api/auth' })
  await client.refreshSession()
  await client.fetch('https://auth.test/api/auth/data')
  await client.signOut()
  expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.credentials)).toEqual(['include', 'include', 'include', 'include'])
})

it('restores a custom-store bearer over a guest SSR session and keeps it across guest updates', async () => {
  const tokenStore = storage()
  tokenStore.setItem(sessionTokenKey(baseUrl), 'alice-token')
  const client = createAuthClient({ baseUrl, strategy: 'token', tokenStore, session: guest })
  const onSession = vi.fn()
  const controller = createMarkoAuth({ client, onSession, session: guest })
  try {
    await vi.waitFor(() => expect(onSession).toHaveBeenLastCalledWith(account))
    controller.setSession(guest)
    expect(client.session.user?.id).toBe('alice')
    expect(localStorage.getItem(sessionTokenKey(baseUrl))).toBeNull()
    await controller.signOut({ everywhere: true })
    expect(tokenStore.getItem(sessionTokenKey(baseUrl))).toBeNull()
    const [, init] = vi.mocked(fetch).mock.calls.find(([url]) => url === `${baseUrl}/signout?everywhere=true`)!
    expect(init?.credentials).toBe('omit')
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer alice-token')
  } finally {
    controller.dispose()
  }
})

it.each(['getItem', 'setItem', 'removeItem'] as const)('reports a typed error when tokenStore.%s throws', async (method) => {
  const tokenStore = storage()
  tokenStore.setItem(sessionTokenKey(baseUrl), 'alice-token')
  tokenStore[method].mockImplementation(() => { throw new Error('private storage details') })
  const client = createAuthClient({ baseUrl, strategy: 'token', tokenStore })
  const action = method === 'setItem' ? client.applySessionToken('new') : method === 'removeItem' ? client.signOut() : client.refreshSession()
  await expect(action).rejects.toBeInstanceOf(GauClientError)
  await expect(action).rejects.toMatchObject({ code: 'TOKEN_STORAGE_FAILED' })
  expect(client.sessionError).toMatchObject({ code: 'TOKEN_STORAGE_FAILED' })
  expect(String(client.sessionError)).not.toContain('private')
  expect(client.session.user).toBeNull()
})

it('rejects a store that silently ignores writes or removals', async () => {
  const tokenStore = storage()
  const client = createAuthClient({ baseUrl, strategy: 'token', tokenStore })
  tokenStore.setItem.mockImplementationOnce(() => {})
  await expect(client.applySessionToken('alice-token')).rejects.toMatchObject({ code: 'TOKEN_STORAGE_FAILED' })
  expect(fetch).not.toHaveBeenCalled()
  await client.applySessionToken('alice-token')
  tokenStore.removeItem.mockImplementationOnce(() => {})
  await expect(client.signOut()).rejects.toMatchObject({ code: 'TOKEN_STORAGE_FAILED' })
  expect(client.sessionError).toMatchObject({ code: 'TOKEN_STORAGE_FAILED' })
})

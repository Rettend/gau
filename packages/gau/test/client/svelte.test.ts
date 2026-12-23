import { afterEach, expect, it, vi } from 'vite-plus/test'
import { createSvelteAuth } from '../../src/client/svelte/index.svelte'
import { createAuthClient } from '../../src/client/vanilla'
import { signedIn } from './sessions'

const mount = vi.hoisted(() => vi.fn<(callback: () => (() => void) | void) => void>())
vi.mock('svelte', async (original) => ({
  ...await original<typeof import('svelte')>(),
  onMount: mount,
  setContext: vi.fn(),
}))

afterEach(() => {
  mount.mockClear()
  vi.unstubAllGlobals()
})

const cookie = signedIn('cookie')
const nextCookie = signedIn('next-cookie')

it.each([false, true])('ignores cookie hydration and updates in token mode (supplied client: %s)', async (supplied) => {
  const baseUrl = 'https://app.test/api/auth'
  const token = signedIn('token')
  const tokenStore = { getItem: () => 'app-token', setItem: vi.fn(), removeItem: vi.fn() }
  const options = { baseUrl, strategy: 'token' as const, tokenStore }
  vi.stubGlobal('window', { location: { search: '', hash: '' } })
  const pending = Promise.withResolvers<Response>()
  const fetchSession = vi.fn(() => pending.promise)
  vi.stubGlobal('fetch', fetchSession)
  const auth = supplied
    ? createSvelteAuth({ client: createAuthClient(options), session: cookie })
    : createSvelteAuth({ ...options, session: cookie })
  expect(auth.session.user).toBeNull()
  expect(auth.isLoading).toBe(true)
  const cleanup = mount.mock.lastCall![0]()
  try {
    await vi.waitFor(() => expect(fetchSession).toHaveBeenCalledWith(`${baseUrl}/session`, {
      credentials: 'omit',
      headers: new Headers({ Accept: 'application/json', Authorization: 'Bearer app-token' }),
    }))
    auth.setSession(nextCookie)
    expect(auth.session.user).toBeNull()
    pending.resolve(Response.json(token))
    await vi.waitFor(() => expect(auth.isLoading).toBe(false))
    auth.setSession(nextCookie)
    expect(auth.session).toEqual(token)
  } finally {
    cleanup?.()
  }
})

it('hydrates a cookie session and applies server updates', () => {
  const auth = createSvelteAuth({ session: cookie })
  expect(auth.session).toEqual(cookie)
  expect(auth.isLoading).toBe(false)
  auth.setSession(nextCookie)
  expect(auth.session).toEqual(nextCookie)
})

it('renders only the given session when a client is shared between server renders', () => {
  const client = createAuthClient({ baseUrl: '/api/auth' })
  const first = createSvelteAuth({ client, session: cookie })
  const second = createSvelteAuth({ client })
  expect(first.session).toEqual(cookie)
  expect(first.isLoading).toBe(false)
  expect(second.session.user).toBeNull()
  expect(second.isLoading).toBe(true)
  expect(client.session.user).toBeNull()
  expect(client.sessionLoaded).toBe(false)
})

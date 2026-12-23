import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { SESSION_GENERATION_KEY, SESSION_USER_KEY, sessionTokenKey } from '../../src/client/token'
import { createAuthClient } from '../../src/client/vanilla'
import { guest, signedIn } from './sessions'

const env = vi.hoisted(() => ({ browser: true }))
vi.mock('esm-env', () => ({
  get BROWSER() { return env.browser },
  DEV: false,
}))

const session = (id: string | null) => id
  ? signedIn(id, ['github'])
  : guest(['github'])

let values: Map<string, string>
let writes: { key: string, newValue: string | null }[]
let serverUser: string | null
let fetch: ReturnType<typeof vi.fn>

beforeEach(() => {
  env.browser = true
  values = new Map()
  writes = []
  serverUser = null
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
      writes.push({ key, newValue: value })
    },
    removeItem: (key: string) => {
      values.delete(key)
      writes.push({ key, newValue: null })
    },
  })
  // The session cookie is shared by every tab, so the server sees the same user for all of them.
  fetch = vi.fn(async () => Response.json(session(serverUser)))
  vi.stubGlobal('fetch', fetch)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function openTab(user: string | null = null) {
  const window = new EventTarget()
  vi.stubGlobal('window', window)
  const client = createAuthClient({ baseUrl: '/api/auth', session: session(user) })
  const stop = client.onSessionChange(() => {})
  return { window, client, stop }
}

// Browsers fire storage events only in the other tabs of the origin.
function deliver(tab: { window: EventTarget }, since: number) {
  for (const { key, newValue } of writes.slice(since))
    tab.window.dispatchEvent(Object.assign(new Event('storage'), { key, newValue }))
}

async function settle() {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve))
}

it('follows a cookie-mode sign-in and sign-out in another tab, with one read per tab', async () => {
  const a = openTab()
  const b = openTab()

  // Tab A returns from a cookie sign-in and reads its session.
  serverUser = 'alice'
  await a.client.refreshSession()
  expect(writes).toEqual([{ key: `${SESSION_USER_KEY}:cookie:/api/auth`, newValue: 'alice' }])

  deliver(b, 0)
  await vi.waitFor(() => expect(b.client.session.user?.id).toBe('alice'))
  await settle()
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(writes).toHaveLength(1)

  serverUser = null
  await a.client.refreshSession()
  expect(writes.at(-1)).toEqual({ key: `${SESSION_USER_KEY}:cookie:/api/auth`, newValue: null })
  deliver(b, 1)
  await vi.waitFor(() => expect(b.client.session.user).toBeNull())
  await settle()
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(writes).toHaveLength(2)
})

it('never answers another tab, even when its read sees a different user', async () => {
  const a = openTab()
  const b = openTab()
  serverUser = 'alice'
  await a.client.refreshSession()
  serverUser = 'bob'
  deliver(b, 0)
  await vi.waitFor(() => expect(b.client.session.user?.id).toBe('bob'))
  await settle()
  expect(writes).toHaveLength(1)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('tells other tabs about a server-rendered session once', async () => {
  const a = openTab()
  serverUser = 'alice'
  const b = openTab('alice')
  expect(writes).toEqual([{ key: `${SESSION_USER_KEY}:cookie:/api/auth`, newValue: 'alice' }])
  deliver(a, 0)
  await vi.waitFor(() => expect(a.client.session.user?.id).toBe('alice'))
  await settle()
  expect(fetch).toHaveBeenCalledOnce()

  // Listening again later does not announce what may be stale by then.
  b.stop()
  values.clear()
  b.client.onSessionChange(() => {})
  expect(writes).toHaveLength(1)
})

it('does not read again when the tab already shows the announced user', async () => {
  const b = openTab('alice')
  b.window.dispatchEvent(Object.assign(new Event('storage'), { key: `${SESSION_USER_KEY}:cookie:/api/auth`, newValue: 'alice' }))
  await settle()
  expect(fetch).not.toHaveBeenCalled()
})

it('waits for a read already following another key before reading again', async () => {
  const b = openTab()
  serverUser = 'alice'
  b.window.dispatchEvent(Object.assign(new Event('storage'), { key: `${SESSION_GENERATION_KEY}:cookie:/api/auth`, newValue: '1' }))
  b.window.dispatchEvent(Object.assign(new Event('storage'), { key: `${SESSION_USER_KEY}:cookie:/api/auth`, newValue: 'alice' }))
  await vi.waitFor(() => expect(b.client.session.user?.id).toBe('alice'))
  await settle()
  expect(fetch).toHaveBeenCalledOnce()
})

it('records the user from server data passed to setSession', () => {
  const a = openTab()
  a.client.setSession(session('alice'))
  a.client.setSession(session('alice'))
  expect(writes).toEqual([
    { key: `${SESSION_GENERATION_KEY}:cookie:/api/auth`, newValue: expect.any(String) },
    { key: `${SESSION_USER_KEY}:cookie:/api/auth`, newValue: 'alice' },
  ])
})

it('stays inactive on the server', async () => {
  env.browser = false
  const a = openTab()
  serverUser = 'alice'
  await a.client.refreshSession()
  a.client.setSession(session('bob'))
  expect(writes).toEqual([])
})

it('does not echo refreshed bearer tokens when every session read returns a distinct signature', async () => {
  let signature = 0
  fetch.mockImplementation(() => {
    const response = Response.json(session('alice'), { headers: { 'X-Refreshed-Token': `jwt-${++signature}` } })
    Object.defineProperty(response, 'url', { value: 'https://auth.test/api/auth/session' })
    return response
  })
  const baseUrl = 'https://auth.test/api/auth'
  const first = createAuthClient({ baseUrl, strategy: 'token' })
  const target = new EventTarget()
  vi.stubGlobal('window', target)
  const other = createAuthClient({ baseUrl, strategy: 'token' })
  const unrelated = createAuthClient({ baseUrl })
  const wrongMount = createAuthClient({ baseUrl: 'https://auth.test/other', strategy: 'token' })
  for (const client of [other, unrelated, wrongMount]) client.onSessionChange(() => {})
  values.set(sessionTokenKey(baseUrl), 'original')
  await first.refreshSession()
  const count = writes.length
  deliver({ window: target }, 0)
  await vi.waitFor(() => expect(other.session.user?.id).toBe('alice'))
  await settle()
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(writes).toHaveLength(count)
  expect(values.get(sessionTokenKey(baseUrl))).toBe('jwt-1')
  expect(unrelated.sessionLoaded).toBe(false)
  expect(wrongMount.sessionLoaded).toBe(false)
})

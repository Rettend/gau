import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters/memory'
import { createAuth, createHandler } from '../../src'
import { parseCookies } from '../../src/core/cookies'
import { impersonation } from '../../src/plugins/impersonation'
import { roles } from '../../src/plugins/roles'
import { mockProvider } from '../handler'

const ORIGIN = 'https://app.test'

function setup() {
  const auth = createAuth({
    adapter: MemoryAdapter(),
    providers: [mockProvider],
    jwt: { secret: 'a'.repeat(32) },
    session: { refresh: { threshold: 0 } },
    plugins: [roles(), impersonation()],
  })
  const handler = createHandler(auth)
  const jar = new Map<string, string>()

  function store(cookies: string[]) {
    for (const cookie of cookies) {
      const [[name, value]] = [...parseCookies(cookie.split(';', 1)[0])] as [[string, string]]
      if (cookie.includes('Max-Age=0')) jar.delete(name)
      else jar.set(name, value)
    }
  }

  async function send(path: string, body?: unknown, init: RequestInit = { method: 'POST' }) {
    const Cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
    const response = await handler(
      new Request(`${ORIGIN}/api/auth/${path}`, {
        ...init,
        headers: { Cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
    expect(response.status).toBeLessThan(400)
    return response
  }

  const get = (path: string) => send(path, undefined, {})
  const currentUser = async () => (await (await get('session')).json()).user?.id ?? null

  async function signIn(id: string) {
    vi.mocked(mockProvider.validateCallback).mockResolvedValue({
      user: { id, name: id, email: null, emailVerified: false, avatar: null, raw: {} },
      tokens: { accessToken: 'token' },
    })
    const started = await get('mock')
    store(started.headers.getSetCookie())
    const state = new URL(started.headers.get('Location')!).searchParams.get('state')
    store((await get(`callback/mock?code=code&state=${state}`)).headers.getSetCookie())
  }

  return { auth, jar, store, send, get, currentUser, signIn }
}

describe('a refresh that arrives after the session changed', () => {
  beforeEach(() => {
    vi.mocked(mockProvider.getAuthorizationUrl).mockImplementation(
      async ({ state }) => new URL(`https://provider.test/?state=${state}`),
    )
  })
  afterEach(() => {
    vi.resetAllMocks()
  })

  it.each(['no session change', 'sign-in', 'sign-out', 'issued session', 'impersonation', 'end of impersonation'])(
    '%s',
    async (change) => {
      const browser = setup()
      const { auth } = browser
      await browser.signIn('first')
      const first = (await browser.currentUser())!
      await auth.adapter.updateUser({ id: first, role: 'admin' })
      const target = await auth.adapter.createUser({})
      if (change === 'end of impersonation')
        browser.store((await browser.send('impersonation/start', { userId: target.id })).headers.getSetCookie())

      const delayed = (await browser.get('session')).headers.getSetCookie()
      expect(delayed).toHaveLength(1)

      if (change === 'sign-in') await browser.signIn('second')
      else if (change === 'sign-out') browser.store((await browser.send('signout')).headers.getSetCookie())
      else if (change === 'issued session') browser.store((await auth.issueSession(target.id)).cookies)
      else if (change === 'impersonation')
        browser.store((await browser.send('impersonation/start', { userId: target.id })).headers.getSetCookie())
      else if (change === 'end of impersonation')
        browser.store((await browser.send('impersonation/end')).headers.getSetCookie())

      const changed = await browser.currentUser()
      if (change === 'no session change' || change === 'end of impersonation') expect(changed).toBe(first)
      else expect(changed).not.toBe(first)

      browser.store(delayed)
      expect(await browser.currentUser()).toBe(change === 'no session change' ? first : null)

      await browser.signIn('third')
      const third = await browser.currentUser()
      expect(third).not.toBeNull()
      browser.store((await browser.get('session')).headers.getSetCookie())
      expect(await browser.currentUser()).toBe(third)
    },
  )

  it('restores an administrator whose session was refreshed before impersonating', async () => {
    const browser = setup()
    await browser.signIn('admin')
    const admin = (await browser.currentUser())!
    await browser.auth.adapter.updateUser({ id: admin, role: 'admin' })
    browser.store((await browser.get('session')).headers.getSetCookie())
    const target = await browser.auth.adapter.createUser({})
    browser.store((await browser.send('impersonation/start', { userId: target.id })).headers.getSetCookie())
    expect(await browser.currentUser()).toBe(target.id)
    browser.store((await browser.send('impersonation/end')).headers.getSetCookie())
    expect(await browser.currentUser()).toBe(admin)
  })

  it('lists every cookie in the server API results', async () => {
    const { auth } = setup()
    const admin = await auth.adapter.createUser({ role: 'admin' })
    const target = await auth.adapter.createUser({})
    const names = (cookies: string[]) => cookies.map((cookie) => cookie.split('=', 1)[0])
    const issued = await auth.issueSession(admin.id)
    expect(names(issued.cookies)).toEqual(['__Host-gau-session', '__Host-gau-session-epoch'])
    expect(issued.cookies[0]).toBe(issued.cookie)
    const started = await auth.startImpersonation(admin.id, target.id)
    expect(names(started.cookies)).toEqual([
      '__Host-gau-session',
      '__Host-gau-session-stash',
      '__Host-gau-session-epoch',
    ])
    const Cookie = started.cookies.map((cookie) => cookie.split(';', 1)[0]).join('; ')
    const ended = await auth.endImpersonation(new Request(ORIGIN, { headers: { Cookie } }))
    expect(names(ended!.cookies)).toEqual([
      '__Host-gau-session',
      '__Host-gau-session-stash',
      '__Host-gau-session-epoch',
    ])
    const refreshed = await auth.refreshSession(new Request(ORIGIN, { headers: { Cookie } }))
    expect(refreshed!.cookies).toEqual([refreshed!.cookie])
  })
})

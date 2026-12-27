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

  const cookieHeader = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ')

  async function send(path: string, body?: unknown, init: RequestInit = { method: 'POST' }) {
    const Cookie = cookieHeader()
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

  return { auth, jar, store, cookieHeader, send, get, currentUser, signIn }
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
      expect(await browser.currentUser()).toBe(changed)

      await browser.signIn('third')
      const third = await browser.currentUser()
      expect(third).not.toBeNull()
      browser.store((await browser.get('session')).headers.getSetCookie())
      expect(await browser.currentUser()).toBe(third)
    },
  )

  it('puts the new session back in the session cookie, whatever the threshold is', async () => {
    const browser = setup()
    await browser.signIn('first')
    const delayed = (await browser.get('session')).headers.getSetCookie()
    await browser.signIn('second')
    const second = await browser.currentUser()
    browser.store(delayed)

    const patient = createAuth({
      adapter: browser.auth.adapter,
      providers: [mockProvider],
      jwt: { secret: 'a'.repeat(32) },
    })
    const restored = await createHandler(patient)(
      new Request(`${ORIGIN}/api/auth/session`, { headers: { Cookie: browser.cookieHeader() } }),
    )
    browser.store(restored.headers.getSetCookie())
    browser.jar.delete('__Host-gau-session-backup')
    expect(second).not.toBeNull()
    expect(await browser.currentUser()).toBe(second)
  })

  it('keeps the copy of a new session for ten minutes at most, and drops it at sign-out', async () => {
    const { auth, signIn, send, jar } = setup()
    const user = await auth.adapter.createUser({})
    const copy = (cookies: string[]) => cookies.find((cookie) => cookie.startsWith('__Host-gau-session-backup='))
    expect(copy((await auth.issueSession(user.id)).cookies)).toMatch(/Max-Age=600;.*HttpOnly/)
    expect(copy((await auth.issueSession(user.id, { ttl: 60 })).cookies)).toContain('Max-Age=60;')
    await signIn('first')
    expect(jar.has('__Host-gau-session-backup')).toBe(true)
    expect(copy((await send('signout')).headers.getSetCookie())).toContain('Max-Age=0')
  })

  it('stays signed out when only the copy was left to sign out of', async () => {
    const browser = setup()
    await browser.signIn('first')
    const delayed = (await browser.get('session')).headers.getSetCookie()
    await browser.signIn('second')
    browser.jar.delete('__Host-gau-session')
    browser.store((await browser.send('signout')).headers.getSetCookie())
    browser.store(delayed)
    expect(await browser.currentUser()).toBeNull()
  })

  it('ignores a copy from before the last change of session', async () => {
    const browser = setup()
    await browser.signIn('first')
    const delayed = (await browser.get('session')).headers.getSetCookie()
    await browser.signIn('second')
    const copy = browser.jar.get('__Host-gau-session-backup')!
    browser.store((await browser.send('signout')).headers.getSetCookie())
    browser.jar.set('__Host-gau-session-backup', copy)
    browser.store(delayed)
    expect(await browser.currentUser()).toBeNull()
  })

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
    expect(names(issued.cookies)).toEqual([
      '__Host-gau-session',
      '__Host-gau-session-epoch',
      '__Host-gau-session-backup',
    ])
    expect(issued.cookies[0]).toBe(issued.cookie)
    const started = await auth.startImpersonation(admin.id, target.id)
    expect(names(started.cookies)).toEqual([
      '__Host-gau-session',
      '__Host-gau-session-stash',
      '__Host-gau-session-epoch',
      '__Host-gau-session-backup',
    ])
    const Cookie = started.cookies.map((cookie) => cookie.split(';', 1)[0]).join('; ')
    const ended = await auth.endImpersonation(new Request(ORIGIN, { headers: { Cookie } }))
    expect(names(ended!.cookies)).toEqual([
      '__Host-gau-session',
      '__Host-gau-session-stash',
      '__Host-gau-session-epoch',
      '__Host-gau-session-backup',
    ])
    const refreshed = await auth.refreshSession(new Request(ORIGIN, { headers: { Cookie } }))
    expect(refreshed!.cookies).toEqual([refreshed!.cookie])
  })
})

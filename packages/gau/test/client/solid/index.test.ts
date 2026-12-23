import { createRoot } from 'solid-js'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { AuthProvider, useAuth } from '../../../src/client/solid'
import type { GauClientPlugin } from '../../../src/client/vanilla'
import { createAuthClient } from '../../../src/client/vanilla'
import { guest, signedIn } from '../sessions'

const settled = vi.hoisted(() => vi.fn<(mount: () => (() => void) | void) => void>())
// The router is an optional peer, so the provider's entry has to load without it.
vi.mock('@solidjs/router', () => {
  throw new Error('@solidjs/router is not installed')
})
vi.mock('@solidjs/web', async (original) => ({
  ...await original<typeof import('@solidjs/web')>(),
  isServer: false,
}))
vi.mock('solid-js', async (original) => ({
  ...await original<typeof import('solid-js')>(),
  onSettled: settled,
}))

afterEach(() => {
  vi.unstubAllGlobals()
  settled.mockClear()
})

it('reports a missing AuthProvider', () => {
  createRoot((dispose) => {
    try {
      expect(useAuth).toThrow('useAuth must be used within an AuthProvider')
    } finally {
      dispose()
    }
  })
})

it.each([false, true])('ignores authenticated cookie data in token mode (already loaded: %s)', async (loaded) => {
  const baseUrl = 'https://app.test/api/auth'
  const cookie = signedIn('cookie')
  const token = signedIn('token')
  const tokenStore = { getItem: () => 'app-token', setItem: vi.fn(), removeItem: vi.fn() }
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(token))))
  const client = createAuthClient({ baseUrl, strategy: 'token', tokenStore })
  if (loaded) await client.refreshSession()

  const external = vi.fn(() => cookie)
  createRoot((dispose) => {
    try {
      let auth!: ReturnType<typeof useAuth>
      const provider: unknown = AuthProvider({
        client,
        session: external,
        get children() {
          auth = useAuth()
          return null
        },
      })
      if (typeof provider === 'function') provider()
      expect(auth.session().user?.id ?? null).toBe(loaded ? 'token' : null)
      expect(auth.isLoading()).toBe(true)
      expect(external).not.toHaveBeenCalled()
    } finally {
      dispose()
    }
  })
})

it('exposes live Solid plugin accessors and actions', async () => {
  vi.stubGlobal('window', { location: { search: '', hash: '' } })
  const counter: GauClientPlugin<'counter', { count: number }, { increment: () => Promise<void> }> = {
    id: 'counter',
    setup(host) {
      return {
        state: { count: 0 },
        actions: { async increment() { host.setState({ count: 1 }) } },
      }
    },
  }
  const plugins = { counter }
  await createRoot(async (dispose) => {
    let auth!: ReturnType<typeof useAuth<unknown, typeof plugins>>
    const provider: unknown = AuthProvider({
      plugins,
      session: guest(),
      get children() {
        auth = useAuth<unknown, typeof plugins>()
        return null
      },
    })
    if (typeof provider === 'function') provider()
    const cleanup = settled.mock.lastCall![0]()
    try {
      const count = auth.count
      expect(count()).toBe(0)
      await auth.increment()
      expect(count()).toBe(1)
    } finally {
      cleanup?.()
      dispose()
    }
  })
})

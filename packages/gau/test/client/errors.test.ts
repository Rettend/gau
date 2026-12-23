import type { ClientAuthControls } from '../../src/client/shared/clientAuth'
import type { AuthAction } from '../../src/client/shared/email'
import { createRoot } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import * as marko from '../../src/client/marko'
import * as solid from '../../src/client/solid'
import * as svelte from '../../src/client/svelte/index.svelte'
import * as vanilla from '../../src/client/vanilla'
import { GauError } from '../../src/core/errors'
import { guest } from './sessions'

const contexts = vi.hoisted(() => new Map<unknown, unknown>())
const svelteMount = vi.hoisted(() => vi.fn<(mount: () => () => void) => void>())
vi.mock('svelte', async (importOriginal) => ({
  ...await importOriginal<typeof import('svelte')>(),
  setContext: (key: unknown, value: unknown) => contexts.set(key, value),
  getContext: (key: unknown) => contexts.get(key),
  onMount: svelteMount,
}))

const baseUrl = 'https://app.test/api/auth'
const session = guest(['github'])
const fail = (code: vanilla.ErrorCode, status: number) => Response.json({
  error: { code, message: `Public message for ${code}` },
}, { status })

function createControls(
  kind: 'vanilla' | 'solid' | 'svelte' | 'marko',
): Pick<ClientAuthControls, 'signIn' | 'signOut' | 'unlinkAccount'> & {
  linkAccount: AuthAction<unknown, unknown>
  refresh: () => Promise<unknown>
} {
  const client = vanilla.createAuthClient({ baseUrl, session })
  switch (kind) {
    case 'vanilla':
      return { ...client, refresh: client.refreshSession }
    case 'svelte':
      svelte.createSvelteAuth({ client })
      return svelte.useAuth()
    case 'marko':
      return marko.createMarkoAuth({ client, onSession() {} })
    case 'solid':
      return createRoot((dispose) => {
        let controls: ReturnType<typeof solid.useAuth> | undefined
        try {
          const provider: unknown = solid.AuthProvider({
            client,
            get children() {
              controls = solid.useAuth()
              return null
            },
          })
          // Solid's context provider evaluates its children lazily.
          if (typeof provider === 'function') provider()
          if (!controls) throw new Error('Solid did not render the auth context')
          return controls
        } finally {
          dispose()
        }
      })
  }
}

afterEach(() => {
  contexts.clear()
  svelteMount.mockClear()
  vi.unstubAllGlobals()
})

it('exposes live Svelte plugin getters and actions from the provider and context', async () => {
  vi.stubGlobal('window', { location: { search: '', hash: '' } })
  const counter: vanilla.GauClientPlugin<'counter', { count: number }, { increment: () => Promise<void> }> = {
    id: 'counter',
    setup(host) {
      return {
        state: { count: 0 },
        actions: { async increment() { host.setState({ count: 1 }) } },
      }
    },
  }
  const plugins = { counter }
  const controller = svelte.createSvelteAuth({ session, plugins })
  const auth = svelte.useAuth<unknown, typeof plugins>()
  const dispose = svelteMount.mock.lastCall![0]()
  try {
    expect(auth.count).toBe(0)
    await controller.increment()
    expect(auth.count).toBe(1)
    expect(controller.count).toBe(1)
  } finally {
    dispose()
  }
})

describe.each([
  ['vanilla', vanilla],
  ['svelte', svelte],
  ['solid', solid],
  ['marko', marko],
] as const)('%s client errors', (kind, entry) => {
  it('throws the exported GauClientError for the last usable login', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fail(entry.ErrorCodes.CANNOT_UNLINK_LAST_LOGIN, 400)))
    const action = createControls(kind).unlinkAccount('github')
    await expect(action).rejects.toBeInstanceOf(entry.GauClientError)
    await expect(action).rejects.toMatchObject({
      code: 'CANNOT_UNLINK_LAST_LOGIN', status: 400, message: 'Public message for CANNOT_UNLINK_LAST_LOGIN',
    })
  })

  it('throws the exported GauClientError for unauthorized linking', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fail(entry.ErrorCodes.UNAUTHORIZED, 401)))
    const action = createControls(kind).linkAccount('github')
    await expect(action).rejects.toBeInstanceOf(entry.GauClientError)
    await expect(action).rejects.toMatchObject({ code: 'UNAUTHORIZED', status: 401 })
  })

  it('throws the server error for a rate-limited email action', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fail(entry.ErrorCodes.EMAIL_RATE_LIMITED, 429)))
    const action = createControls(kind).signIn('email', { email: 'user@example.com' })
    await expect(action).rejects.toBeInstanceOf(entry.GauClientError)
    await expect(action).rejects.toMatchObject({ code: 'EMAIL_RATE_LIMITED', status: 429 })
  })

  it('throws the exported GauClientError on network failure', async () => {
    vi.stubGlobal('window', { location: { hash: '', search: '', origin: 'https://app.test' } })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('private network details')))
    const action = createControls(kind).refresh()
    await expect(action).rejects.toBeInstanceOf(entry.GauClientError)
    await expect(action).rejects.toMatchObject({
      code: entry.ErrorCodes.NETWORK_ERROR, status: undefined, message: 'Cannot reach the auth server.',
    })
  })

  it('preserves the sign-out error if the session refresh fails too', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(fail(entry.ErrorCodes.FORBIDDEN, 403))
      .mockRejectedValueOnce(new TypeError('private network details')))
    const action = createControls(kind).signOut()
    await expect(action).rejects.toBeInstanceOf(entry.GauClientError)
    await expect(action).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 })
  })

  it('returns the link URL and lets the client navigate once by default', async () => {
    const location = { hash: '', search: '', href: 'https://app.test/current', origin: 'https://app.test' }
    vi.stubGlobal('window', { location })
    const url = 'https://provider.test/authorize'
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ url })))
    const controls = createControls(kind)
    expect(await controls.linkAccount('github', { navigate: false })).toBe(url)
    expect(location.href).toBe('https://app.test/current')
    expect(await controls.linkAccount('github')).toBe(url)
    expect(location.href).toBe(url)
  })

  it('passes sign-out everywhere through to the auth server', async () => {
    const fetch = vi.fn(async () => Response.json(session))
    vi.stubGlobal('fetch', fetch)
    await createControls(kind).signOut({ everywhere: true })
    expect(fetch).toHaveBeenCalledWith(`${baseUrl}/signout?everywhere=true`, expect.objectContaining({ method: 'POST' }))
  })

  it('returns the OAuth URL with or without navigation', async () => {
    const location = { hash: '', search: '', href: 'https://app.test/current', origin: 'https://app.test' }
    vi.stubGlobal('window', { location })
    const controls = createControls(kind)
    const url = await controls.signIn('github', { navigate: false, redirectTo: 'https://app.test/after' })
    expect(location.href).toBe('https://app.test/current')
    expect(url).toBe(`${baseUrl}/github?redirectTo=https%3A%2F%2Fapp.test%2Fafter`)
    expect(await controls.signIn('github', { redirectTo: 'https://app.test/after' })).toBe(url)
    expect(location.href).toBe(url)
  })
})

it("passes a plugin route's own error code through to the client", async () => {
  const error = new GauError('INVITE_EXPIRED', 'This invite has expired.', { status: 410 })
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(error.toJSON(), { status: error.status })))
  await expect(vanilla.createAuthClient({ baseUrl }).unlinkAccount('github'))
    .rejects.toMatchObject({ code: 'INVITE_EXPIRED', status: 410, message: 'This invite has expired.' })
})

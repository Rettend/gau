import { afterEach, expect, it, vi } from 'vite-plus/test'
import { createMarkoAuth } from '../../src/client/marko'
import { createAuthClient, type GauClientPlugin } from '../../src/client/vanilla'
import { guest as guestSession, signedIn as userSession } from './sessions'

afterEach(() => vi.unstubAllGlobals())

it('shares sessions between mounted controllers and unsubscribes on disposal', () => {
  vi.stubGlobal('window', { location: { hash: '' } })
  const initial = guestSession()
  const client = createAuthClient({ baseUrl: '/api/auth', session: initial })
  const first = vi.fn()
  const second = vi.fn()
  const a = createMarkoAuth({ client, onSession: first })
  const b = createMarkoAuth({ client, onSession: second })
  expect(first).toHaveBeenLastCalledWith(initial)
  expect(second).toHaveBeenLastCalledWith(initial)

  const signedIn = userSession('alice')
  a.setSession(signedIn)
  expect(first).toHaveBeenLastCalledWith(signedIn)
  expect(second).toHaveBeenLastCalledWith(signedIn)

  a.dispose()
  first.mockClear()
  b.setSession(initial)
  expect(first).not.toHaveBeenCalled()
  expect(second).toHaveBeenLastCalledWith(initial)
  b.dispose()
})

it('publishes initial and updated plugin state and stops publishing on disposal', async () => {
  vi.stubGlobal('window', { location: { hash: '', search: '' } })
  const counter: GauClientPlugin<'counter', { count: number }, { increment: () => Promise<void> }> = {
    id: 'counter',
    setup(host) {
      let count = 0
      return {
        state: { count },
        actions: { async increment() { host.setState({ count: ++count }) } },
      }
    },
  }
  const onPluginState = vi.fn()
  const auth = createMarkoAuth({
    session: guestSession(), plugins: { counter }, onSession: vi.fn(), onPluginState,
  })
  expect(onPluginState).toHaveBeenCalledExactlyOnceWith({ count: 0 })
  await auth.increment()
  expect(onPluginState).toHaveBeenNthCalledWith(2, { count: 1 })
  expect(auth.pluginState.count).toBe(1)
  auth.dispose()
  await auth.increment()
  expect(onPluginState).toHaveBeenCalledTimes(2)
})

it('publishes a refreshed session once', async () => {
  vi.stubGlobal('window', { location: { hash: '', search: '' } })
  const signedIn = userSession('alice')
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(signedIn)))
  const onSession = vi.fn()
  const auth = createMarkoAuth({ session: guestSession(), onSession })
  onSession.mockClear()
  await auth.refresh()
  expect(onSession).toHaveBeenCalledExactlyOnceWith(signedIn)
  auth.dispose()
})

it('exposes session errors and notifies the app until disposal', async () => {
  vi.stubGlobal('window', { location: { hash: '', search: '' } })
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
  const onSessionError = vi.fn()
  const controller = createMarkoAuth({ session: guestSession(), onSession: vi.fn(), onSessionError })
  await expect(controller.refresh()).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
  expect(controller.sessionError).toMatchObject({ code: 'NETWORK_ERROR' })
  expect(onSessionError).toHaveBeenLastCalledWith(controller.sessionError)
  controller.dispose()
  onSessionError.mockClear()
  await controller.refresh().catch(() => {})
  expect(onSessionError).not.toHaveBeenCalled()
})

it('applies a server session once, so the same value cannot undo a sign-out', () => {
  vi.stubGlobal('window', { location: { hash: '', search: '' } })
  const signedIn = userSession('alice')
  const guest = guestSession()
  const client = createAuthClient({ baseUrl: '/api/auth', session: guest })
  const auth = createMarkoAuth({ client, session: signedIn, onSession: vi.fn() })
  client.setSession(guest)

  auth.setSession(signedIn)
  expect(client.session).toEqual(guest)

  const fresh = { ...signedIn }
  auth.setSession(fresh)
  expect(client.session).toBe(fresh)
  auth.dispose()
})

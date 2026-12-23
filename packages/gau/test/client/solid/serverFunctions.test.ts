import type { ServerFunctionsClientConfig } from '@solidjs/web/server-functions/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { configureServerFunctions } from '../../../src/client/solid/serverFunctions'
import { createAuthClient } from '../../../src/client/vanilla'
import { REFRESHED_TOKEN_HEADER, sessionTokenKey } from '../../../src/client/token'

const mocks = vi.hoisted(() => ({
  config: undefined as ServerFunctionsClientConfig | undefined,
  configure: vi.fn((config: ServerFunctionsClientConfig) => {
    mocks.config = config
  }),
}))

vi.mock('esm-env', () => ({ BROWSER: true, DEV: false }))
vi.mock('@solidjs/web', () => ({
  getRequestEvent: () => undefined,
}))
vi.mock('@solidjs/web/server-functions/client', () => ({
  configureServerFunctionsClient: mocks.configure,
}))

const storage = (() => {
  let values: Record<string, string> = {}
  return {
    getItem: (key: string) => values[key] ?? null,
    setItem: (key: string, value: string) => { values[key] = value },
    removeItem: (key: string) => { delete values[key] },
    clear: () => { values = {} },
  }
})()

// Real fetch responses report the final URL; a bare Response does not.
function withUrl(response: Response, url: string) {
  Object.defineProperty(response, 'url', { value: url })
  return response
}

describe('Solid 2 cross-origin server functions', () => {
  beforeEach(() => {
    storage.clear()
    mocks.config = undefined
    mocks.configure.mockClear()
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('window', {
      location: { href: 'http://tauri.localhost/' },
      fetch: globalThis.fetch,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('configures Solid with Gau bearer and refresh handling', async () => {
    storage.setItem(sessionTokenKey('https://api.example.com/api/auth'), 'session-token')
    const prepareRequest = vi.fn((init: RequestInit) => {
      const headers = new Headers(init.headers)
      headers.set('X-Trace-Id', 'trace-id')
      return { ...init, headers }
    })
    const fetch = vi.fn(async () => withUrl(new Response(null, {
      headers: { [REFRESHED_TOKEN_HEADER]: 'refreshed-token' },
    }), 'https://api.example.com/_server/data/server-function'))
    vi.stubGlobal('fetch', fetch)
    window.fetch = fetch

    configureServerFunctions({ strategy: 'token', endpoint: 'https://api.example.com/_server', prepareRequest, fetch })

    expect(mocks.configure).toHaveBeenCalledOnce()
    expect(mocks.config?.endpoint).toBe('https://api.example.com/_server')

    const prepared = await mocks.config!.prepareRequest!({
      method: 'POST',
      headers: { 'X-Server-Function-Id': 'server-function' },
    }, {
      id: 'server-function',
      meta: undefined,
    })
    expect(new Headers(prepared.headers).get('Authorization')).toBe('Bearer session-token')
    expect(new Headers(prepared.headers).get('X-Trace-Id')).toBe('trace-id')
    expect(prepared.credentials).toBe('omit')
    expect(prepareRequest).toHaveBeenCalledOnce()

    const existing = await mocks.config!.prepareRequest!({
      headers: { Authorization: 'Bearer explicit-token' },
    }, {
      id: 'server-function',
      meta: undefined,
    })
    expect(new Headers(existing.headers).get('Authorization')).toBe('Bearer explicit-token')
    expect(existing.credentials).toBe('omit')

    expect(mocks.config?.responseHandler).toBeUndefined()
    expect(globalThis.fetch).toBe(fetch)
    expect(window.fetch).toBe(fetch)
    await mocks.config!.fetch!('https://api.example.com/_server/data/server-function', prepared)
    expect(storage.getItem(sessionTokenKey('https://api.example.com/api/auth'))).toBe('refreshed-token')
  })

  it('uses the supplied client’s strategy, mount and store', async () => {
    const baseUrl = 'https://api.example.com/second'
    const endpoint = 'https://api.example.com/_server'
    const tokenStore = { ...storage, getItem: vi.fn((key: string) => key === sessionTokenKey(baseUrl) ? 'second' : null) }
    const prepare = () => mocks.config!.prepareRequest!({}, { id: 'id', meta: undefined })
    configureServerFunctions({ client: createAuthClient({ baseUrl, tokenStore }), endpoint })
    expect(new Headers((await prepare()).headers).has('Authorization')).toBe(false)
    expect(tokenStore.getItem).not.toHaveBeenCalled()
    const client = createAuthClient({ baseUrl, tokenStore, strategy: 'token' })
    configureServerFunctions({ client, endpoint })
    expect(new Headers((await prepare()).headers).get('Authorization')).toBe('Bearer second')
    expect(() => configureServerFunctions({ client, endpoint: 'https://other.example/_server' })).toThrow()
  })

  it.each(['signout', 'account change'])('ignores a late refreshed token after %s', async (action) => {
    storage.setItem(sessionTokenKey('/api/auth'), 'old-token')
    const pending = Promise.withResolvers<Response>()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => pending.promise),
    )
    configureServerFunctions({ strategy: 'token' })
    const response = mocks.config!.fetch!('/_server/data/read', { headers: { Authorization: 'Bearer old-token' } })
    if (action === 'signout') storage.removeItem(sessionTokenKey('/api/auth'))
    else storage.setItem(sessionTokenKey('/api/auth'), 'new-account-token')
    pending.resolve(withUrl(
      new Response('ok', { headers: { [REFRESHED_TOKEN_HEADER]: 'stale-token' } }),
      'http://tauri.localhost/_server/data/read',
    ))
    await response
    expect(storage.getItem(sessionTokenKey('/api/auth'))).toBe(action === 'signout' ? null : 'new-account-token')
  })

  it.each([
    ['a redirect to another origin', () => withUrl(new Response('ok'), 'https://evil.example/_server/data/read')],
    ['a response without a final URL', () => new Response('ok')],
    ['a failed response', () => withUrl(new Response('no', { status: 500 }), 'http://tauri.localhost/_server/data/read')],
  ])('ignores a refreshed token from %s', async (_name, build) => {
    storage.setItem(sessionTokenKey('/api/auth'), 'session-token')
    vi.stubGlobal('fetch', vi.fn(async () => {
      const response = build()
      response.headers.set(REFRESHED_TOKEN_HEADER, 'attacker-token')
      return response
    }))
    configureServerFunctions({ strategy: 'token' })
    await mocks.config!.fetch!('/_server/data/read', { headers: { Authorization: 'Bearer session-token' } })
    expect(storage.getItem(sessionTokenKey('/api/auth'))).toBe('session-token')
  })

  it('pins a relative endpoint to the page even with an injected document base', async () => {
    vi.stubGlobal('window', {
      location: { href: 'http://tauri.localhost/' },
      document: { baseURI: 'https://evil.example/' },
    })
    storage.setItem(sessionTokenKey('/api/auth'), 'session-token')
    vi.stubGlobal('fetch', vi.fn(async () => withUrl(new Response('ok', {
      headers: { [REFRESHED_TOKEN_HEADER]: 'attacker-token' },
    }), 'https://evil.example/_server/data/read')))
    configureServerFunctions({ strategy: 'token' })
    expect(mocks.config?.endpoint).toBe('http://tauri.localhost/_server')
    await expect(mocks.config!.fetch!('https://evil.example/_server', { headers: { Authorization: 'Bearer session-token' } })).rejects.toMatchObject({ code: 'UNTRUSTED_HOST' })
    expect(fetch).not.toHaveBeenCalled()
    await mocks.config!.fetch!('/_server/data/read', { headers: { Authorization: 'Bearer session-token' } })
    expect(storage.getItem(sessionTokenKey('/api/auth'))).toBe('session-token')
  })

  it('preserves an explicit bearer without replacing the stored account token from its response', async () => {
    storage.setItem(sessionTokenKey('/api/auth'), 'current-token')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { headers: { [REFRESHED_TOKEN_HEADER]: 'other-account-token' } })),
    )
    configureServerFunctions({ strategy: 'token' })
    await mocks.config!.fetch!('/_server/data/read', { headers: { Authorization: 'Bearer explicit-token' } })
    expect(storage.getItem(sessionTokenKey('/api/auth'))).toBe('current-token')
  })
})

import type { PrepareRequestHook } from '@solidjs/web/server-functions/client'
import { decodeProtectedHeader } from 'jose'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters/memory'
import { createHandler } from '../../src/core/handler'
import { createAuth } from '../../src/core/createAuth'
import { configureServerFunctions } from '../../src/client/solid/serverFunctions'
import { SESSION_TOKEN_KEY, sessionTokenKey } from '../../src/client/token'
import { createAuthClient } from '../../src/client/vanilla'
import { v1IssuedAt, v1Sessions } from '../core/v1.fixture'

const serverFunctions = vi.hoisted(() => ({ configure: vi.fn() }))

vi.mock('esm-env', () => ({ BROWSER: true, DEV: false }))
vi.mock('@solidjs/web/server-functions/client', () => ({ configureServerFunctionsClient: serverFunctions.configure }))

const baseUrl = 'https://app.test/api/auth'
const key = sessionTokenKey(baseUrl)
const { secret, token } = v1Sessions.HS256

function storage() {
  const values = new Map<string, string>()
  return {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      values.set(key, value)
    }),
    removeItem: vi.fn((key: string) => {
      values.delete(key)
    }),
  }
}

async function serve(acceptV1: boolean) {
  const auth = createAuth({ adapter: MemoryAdapter(), providers: [], jwt: { secret }, session: { acceptV1 } })
  await auth.adapter.createUser({ id: 'v1-user' })
  const handler = createHandler(auth)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      const response = await handler(new Request(input, init))
      return Object.defineProperty(response, 'url', { value: input })
    }),
  )
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime((v1IssuedAt + 60) * 1000)
  vi.stubGlobal('localStorage', storage())
  vi.stubGlobal('window', { location: new URL('https://app.test/settings'), crypto: globalThis.crypto })
  localStorage.setItem(SESSION_TOKEN_KEY, token)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('moves the 1.x token once when a token client is created', () => {
  createAuthClient({ baseUrl, strategy: 'token' })
  expect(localStorage.getItem(key)).toBe(token)
  expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBeNull()

  vi.mocked(localStorage.setItem).mockClear()
  createAuthClient({ baseUrl, strategy: 'token' })
  expect(localStorage.setItem).not.toHaveBeenCalled()
})

it('keeps a newer token and drops the 1.x one', () => {
  localStorage.setItem(key, 'newer')
  createAuthClient({ baseUrl, strategy: 'token' })
  expect(localStorage.getItem(key)).toBe('newer')
  expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBeNull()
})

it('leaves storage alone in cookie mode', () => {
  createAuthClient({ baseUrl })
  expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBe(token)
  expect(localStorage.getItem(key)).toBeNull()
})

it('moves the token into a custom store', () => {
  const tokenStore = storage()
  createAuthClient({ baseUrl, strategy: 'token', tokenStore })
  expect(tokenStore.getItem(key)).toBe(token)
  expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBeNull()
})

it('creates the client when storage is blocked', () => {
  const tokenStore = storage()
  tokenStore.setItem.mockImplementation(() => {
    throw new Error('blocked')
  })
  expect(() => createAuthClient({ baseUrl, strategy: 'token', tokenStore })).not.toThrow()
  expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBeNull()

  vi.stubGlobal('localStorage', undefined)
  expect(() => createAuthClient({ baseUrl, strategy: 'token' })).not.toThrow()
})

it('stays signed in and stores the replacement', async () => {
  await serve(true)
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  expect((await client.refreshSession()).user?.id).toBe('v1-user')
  expect(decodeProtectedHeader(localStorage.getItem(key)!).kid).toEqual(expect.any(String))
  expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBeNull()
})

it('signs out cleanly when the server refuses the token', async () => {
  await serve(false)
  const client = createAuthClient({ baseUrl, strategy: 'token' })
  expect((await client.refreshSession()).user).toBeNull()
  expect(client.sessionError).toBeNull()
  expect(localStorage.getItem(key)).toBeNull()
  expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBeNull()
})

it('sends the moved token with Solid server functions', async () => {
  configureServerFunctions({ baseUrl, strategy: 'token' })
  const { prepareRequest } = serverFunctions.configure.mock.calls[0]![0] as { prepareRequest: PrepareRequestHook }
  const prepared = await prepareRequest({}, {} as Parameters<PrepareRequestHook>[1])
  expect(new Headers((prepared as RequestInit).headers).get('Authorization')).toBe(`Bearer ${token}`)
})

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters/memory'
import { createAuthClient, ErrorCodes, GauClientError } from '../../src/client/vanilla'
import { createAuth, createHandler } from '../../src'
import { Email, renderEmail } from '../../src/email'
import * as tauriRuntime from '../../src/runtimes/tauri'
import * as token from '../../src/client/token'
import { signedIn } from './sessions'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('email client', () => {
  it('uses signIn for both steps, survives reload, refreshes the session, and removes proof', async () => {
    let code = ''
    let cookie = ''
    const data = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    })
    const auth = createAuth({
      adapter: MemoryAdapter(),
      baseURL: 'https://app.example.com',
      jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' },
      providers: [
        Email({
          from: 'app@example.com',
          rateLimit: { total: 100 },
          send: async () => {},
          render: (context) => {
            code = context.code!
            return renderEmail(context)
          },
        }),
      ],
    })
    const handler = createHandler(auth)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers)
      headers.set('Origin', 'https://app.example.com')
      if (cookie) headers.set('Cookie', cookie)
      const response = await handler(new Request(String(input), { ...init, headers }))
      const setCookie = response.headers.get('Set-Cookie')
      if (setCookie) cookie = setCookie.split(';')[0]!
      return response
    })
    const first = createAuthClient<typeof auth>({ baseUrl: 'https://app.example.com/api/auth' })
    const result = await first.signIn('email', { email: 'user@example.com' })
    const second = createAuthClient<typeof auth>({ baseUrl: 'https://app.example.com/api/auth' })
    const listener = vi.fn()
    second.onSessionChange(listener)
    await expect(
      second.signIn('email', { challengeId: result.challengeId, code: code === '000000' ? '111111' : '000000' }),
    ).rejects.toMatchObject({ code: 'EMAIL_VERIFICATION_INVALID' })
    await expect(second.signIn('email', { challengeId: result.challengeId, code })).resolves.toEqual({
      status: 'authenticated',
    })
    expect(listener).toHaveBeenCalled()
    expect(second.session.user?.email).toBe('user@example.com')
    expect(data.size).toBe(0)
  })

  it('uses token sessions directly in Tauri without an OAuth redirect', async () => {
    vi.spyOn(tauriRuntime, 'isTauri').mockReturnValue(true)
    const store = vi.spyOn(token, 'storeSessionToken').mockImplementation(() => {})
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({
          status: 'verification-required',
          challengeId: 'id',
          expiresAt: Date.now() + 600000,
          retryAfter: 60,
        }),
      )
      .mockResolvedValueOnce(Response.json({ status: 'authenticated', token: 'session-token' }))
      .mockResolvedValueOnce(Response.json(signedIn('user')))
    const client = createAuthClient({ baseUrl: 'https://app.example.com/api/auth' })
    const result = await client.signIn('email', { email: 'user@example.com' })
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string).session).toBe('token')
    const completed = await client.signIn('email', { challengeId: result.challengeId, code: '123456' })
    expect(completed).toEqual({ status: 'authenticated' })
    expect(store).toHaveBeenCalledWith('session-token', 'https://app.example.com/api/auth', undefined)
  })
})

describe('after the server accepted a change', () => {
  const baseUrl = 'https://app.example.com/api/auth'
  const challenge = () =>
    Response.json({
      status: 'verification-required',
      challengeId: 'id',
      expiresAt: Date.now() + 600000,
      retryAfter: 60,
    })
  const offline = () => Promise.reject(new TypeError('offline'))

  it.each([
    ['a sign-in code with cookies', 'cookie', false],
    ['a link code', 'cookie', true],
    ['a sign-in code for a token', 'token', false],
  ] as const)('resolves %s when the session read fails', async (_name, strategy, linking) => {
    vi.spyOn(token, 'storeSessionToken').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch')
      .mockImplementation(offline)
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(
        Response.json({ status: 'authenticated', ...(strategy === 'token' && { token: 'session-token' }) }),
      )
    const client = createAuthClient({ baseUrl, strategy })
    const action = linking ? client.linkAccount : client.signIn
    const { challengeId } = await action('email', { email: 'user@example.com' })
    await expect(action('email', { challengeId, code: '123456' })).resolves.toEqual({ status: 'authenticated' })
    expect(client.sessionError).toMatchObject({ code: 'NETWORK_ERROR' })
  })

  it('resolves an unlink when the session read fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(offline).mockResolvedValueOnce(new Response())
    const client = createAuthClient({ baseUrl })
    await expect(client.unlinkAccount('github')).resolves.toBeUndefined()
    expect(client.sessionError).toMatchObject({ code: 'NETWORK_ERROR' })
  })

  it('still rejects when the new token cannot be saved', async () => {
    vi.spyOn(token, 'storeSessionToken').mockImplementation(() => {
      throw new GauClientError(ErrorCodes.TOKEN_STORAGE_FAILED)
    })
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(Response.json({ status: 'authenticated', token: 'session-token' }))
    const client = createAuthClient({ baseUrl, strategy: 'token' })
    const { challengeId } = await client.signIn('email', { email: 'user@example.com' })
    await expect(client.signIn('email', { challengeId, code: '123456' })).rejects.toMatchObject({
      code: 'TOKEN_STORAGE_FAILED',
    })
  })
})

import { describe, expect, it } from 'vite-plus/test'
import { createAuth, createHandler, createWebAuth, GauConfigError } from '../../src'
import { SESSION_COOKIE_NAME } from '../../src/core/cookies'
import { MemoryAdapter } from '../../src/adapters'
import { Email, renderEmail } from '../../src/email'
import { sha256 } from '../../src/email/crypto'
import { LAST_PROVIDER_COOKIE_NAME, lastUsedProvider } from '../../src/plugins/lastUsedProvider'
import { bindOAuthCallback, mockProvider, STATE } from '../handler'

const root = 'https://app.example.com'
const secret = 'test-auth-secret-at-least-32-bytes'

describe('lastUsedProvider', () => {
  it('uses the session cookie policy at an OAuth callback and leaves the cookie on sign-out', async () => {
    const cookieName = 'previous-provider'
    const auth = createAuth({
      adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret },
      cookies: { sameSite: 'strict', httpOnly: true, path: '/app' },
      plugins: [lastUsedProvider({ cookieName, maxAge: 123 })],
    })
    const handler = createHandler(auth)
    const request = new Request(`${root}/api/auth/callback/mock?code=code&state=${STATE}&redirect=false`)
    await bindOAuthCallback(auth, request)
    const response = await handler(request)
    expect(response.status).toBe(200)
    const cookie = response.headers.getSetCookie().find(cookie => cookie.startsWith(`${cookieName}=`))
    expect(cookie).toContain(`${cookieName}=mock; Max-Age=123`)
    expect(cookie).toContain('SameSite=Strict')
    expect(cookie).toContain('Secure')
    expect(cookie).toContain('Path=/app')
    expect(cookie).not.toContain('HttpOnly')
    const requestCookie = cookie!.split(';')[0]!
    const signOut = await handler(new Request(`${root}/api/auth/signout`, {
      method: 'POST', headers: { Origin: root, Cookie: requestCookie },
    }))
    expect(signOut.status).toBe(200)
    expect(signOut.headers.getSetCookie().some(cookie => cookie.startsWith(`${cookieName}=`))).toBe(false)
    expect(auth.getLastUsedProvider(new Request(root, { headers: { Cookie: requestCookie } }))).toBe('mock')
  })

  it('records token-mode email sign-in using the effective cookie policy', async () => {
    let code: string | undefined
    const auth = createAuth({
      adapter: MemoryAdapter(), baseURL: root, development: true, jwt: { secret },
      cookies: { sameSite: 'none' }, trustedOrigins: [root],
      providers: [Email({
        from: 'app@example.com', send: async () => {},
        render(context) {
          code = context.code
          return renderEmail(context)
        },
      })],
      plugins: [lastUsedProvider({ maxAge: 180 })],
    })
    const { handle } = createWebAuth(auth)
    const post = (body: unknown) => handle(new Request(`${root}/api/auth/email`, {
      method: 'POST', headers: { Origin: root, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }))
    const verifier = 'client-proof'
    const start = await post({ email: 'person@example.com', session: 'token', clientChallenge: await sha256(verifier) })
    expect(start.status).toBe(200)
    const { challengeId } = await start.json()
    expect(code).toMatch(/^\d{6}$/)
    const response = await post({ challengeId, code, verifier })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ token: expect.any(String) })
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringContaining(`${LAST_PROVIDER_COOKIE_NAME}=email; Max-Age=180`),
    ])
    const cookie = response.headers.getSetCookie()[0]
    expect(cookie).toContain('SameSite=None')
    expect(cookie).toContain('Secure')
    expect(cookie).not.toContain('HttpOnly')
    expect(auth.getLastUsedProvider(new Request(root, { headers: { Cookie: cookie.split(';')[0]! } }))).toBe('email')
  })

  it('does not change the last used provider when linking', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret },
      plugins: [lastUsedProvider()],
    })
    const user = await auth.adapter.createUser({})
    const token = (await auth.issueSession(user.id)).token
    const request = new Request(`${root}/api/auth/callback/mock?code=code&state=${STATE}&redirect=false`)
    await bindOAuthCallback(auth, request, { linkUserId: user.id }, `${SESSION_COOKIE_NAME}=${token}`)
    const response = await createHandler(auth)(request)
    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie().some(cookie => cookie.startsWith(`${LAST_PROVIDER_COOKIE_NAME}=`))).toBe(false)
    expect((await auth.adapter.getUserByAccount('mock', 'provider-user-id'))?.id).toBe(user.id)
  })

  it('ignores missing and unknown providers', () => {
    const plugin = lastUsedProvider()
    const config = { adapter: MemoryAdapter(), jwt: { secret }, plugins: [plugin] as const }
    const open = createAuth({ ...config, providers: [mockProvider] })
    const closed = createAuth({ ...config, providers: [] })
    const request = (cookie: string) => new Request(root, { headers: { Cookie: cookie } })
    expect(open.getLastUsedProvider(request(`${LAST_PROVIDER_COOKIE_NAME}=unconfigured`))).toBeNull()
    expect(open.getLastUsedProvider(request('unrelated=mock'))).toBeNull()
    expect(open.getLastUsedProvider(request(`${LAST_PROVIDER_COOKIE_NAME}=mock`))).toBe('mock')
    expect(closed.getLastUsedProvider(request(`${LAST_PROVIDER_COOKIE_NAME}=mock`))).toBeNull()
  })

  it.each([
    { cookieName: '__gau-reserved' }, { cookieName: '__Host-gau-session' }, { cookieName: '__Secure-gau-session-token' },
    { cookieName: '' }, { cookieName: 'bad name' }, { cookieName: 'bad=name' },
    { maxAge: 0 }, { maxAge: -1 }, { maxAge: 1.5 }, { maxAge: Infinity },
  ])('rejects invalid cookie options %j', (option) => {
    expect(() => createAuth({ adapter: MemoryAdapter(), providers: [], plugins: [lastUsedProvider(option)] })).toThrow(GauConfigError)
  })
})

import type { CreateAuthOptions } from '../../src'
import { describe, expect, it } from 'vite-plus/test'
import { cookieName, createAuth, createHandler } from '../../src'
import { MemoryAdapter } from '../../src/adapters/memory'
import { Email } from '../../src/email'
import { impersonation } from '../../src/plugins/impersonation'
import { lastUsedProvider } from '../../src/plugins/lastUsedProvider'
import { roles } from '../../src/plugins/roles'
import { mockProvider } from '../handler'

const origin = 'https://app.test'

it('does not give ineligible cookies a browser-enforced prefix', () => {
  expect(cookieName({ development: false, cookieOptions: { path: '/app' } }, 'session')).toBe('__gau-session-token')
  expect(cookieName({ development: false, cookieOptions: { secure: false, domain: 'app.test' } }, 'session')).toBe('__gau-session-token')
  expect(cookieName({ development: true, cookieOptions: { sameSite: 'none' } }, 'session')).toBe('__gau-session-token')
})

describe.each([
  { settings: {}, session: '__Host-gau-session', prefix: '__Host-gau-', other: '__gau-session-token', secure: true },
  { settings: { development: true }, session: '__gau-session-token', prefix: '__gau-', other: '__Host-gau-session', secure: false },
  {
    settings: { cookies: { domain: 'app.test' } },
    session: '__Secure-gau-session-token',
    prefix: '__Secure-gau-',
    other: '__Host-gau-session',
    secure: true,
  },
] satisfies {
  settings: Partial<CreateAuthOptions<[]>>
  session: string
  prefix: string
  other: string
  secure: boolean
}[])('cookie names ($session)', ({ settings, session: sessionName, prefix, other, secure }) => {
  it('uses the resolved names on every auth cookie and ignores the other session name', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      baseURL: origin,
      ...settings,
      providers: [
        mockProvider,
        Email({ from: 'auth@app.test', mode: 'link', rateLimit: { total: 100 }, send: async () => {} }),
      ],
      jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' },
      plugins: [roles(), impersonation(), lastUsedProvider()],
    })
    const admin = await auth.adapter.createUser({ role: 'admin' })
    const target = await auth.adapter.createUser({})
    const session = await auth.issueSession(admin.id)
    const wrongName = `${other}=${session.token}`
    const pair = `${sessionName}=${session.token}`
    const handler = createHandler(auth)
    const send = (path: string, { cookie = pair, body }: { cookie?: string; body?: unknown } = {}) =>
      handler(
        new Request(`${origin}/api/auth/${path}`, {
          method: body ? 'POST' : 'GET',
          headers: { origin, Cookie: cookie, 'Content-Type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
        }))
      const verifyCookie = (cookie: string | undefined, name: string) => {
        expect(cookie?.split('=', 1)[0]).toBe(name)
        expect(cookie).toContain('; Path=/')
        expect(cookie?.includes('; Secure')).toBe(secure)
        expect(cookie?.includes('; Domain=app.test')).toBe(Boolean(settings.cookies?.domain))
      }

      expect(session.cookieName).toBe(sessionName)
      verifyCookie(session.cookie, sessionName)
      expect((await (await send('session', { cookie: wrongName })).json()).user).toBeNull()
      expect((await (await send('session', { cookie: `${other}=incorrect; ${pair}` })).json()).user.id).toBe(admin.id)

    const oauth = await send('mock')
    const oauthCookie = oauth.headers.getSetCookie()[0]
    verifyCookie(oauthCookie, oauthCookie!.split('=', 1)[0]!)
    expect(oauthCookie!.startsWith(`${prefix}oauth-transaction-`)).toBe(true)

      const email = await send('email', { body: { email: 'user@app.test', clientChallenge: 'a'.repeat(64) } })
      const { challengeId } = await email.json()
      verifyCookie(email.headers.getSetCookie()[0], `${prefix}email-${challengeId}`)

      const started = await send('impersonation/start', { body: { userId: target.id } })
      const cookies = started.headers.getSetCookie()
      verifyCookie(cookies[0], sessionName)
      verifyCookie(cookies[1], `${prefix}session-stash`)
      const ended = await send('impersonation/end', { body: {}, cookie: cookies.map(cookie => cookie.split(';', 1)[0]).join('; ') })
      expect(ended.status).toBe(200)
      verifyCookie(ended.headers.getSetCookie()[0], sessionName)
      verifyCookie(ended.headers.getSetCookie()[1], `${prefix}session-stash`)

      expect(auth.getLastUsedProvider(new Request(origin, { headers: { Cookie: 'gau-last-provider=mock' } }))).toBe('mock')
    })
  },
)

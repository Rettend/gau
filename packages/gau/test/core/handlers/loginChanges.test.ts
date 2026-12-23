import type { GauPlugin } from '../../../src'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters/memory'
import { createAuth, createHandler, ErrorCodes } from '../../../src'
import { SESSION_COOKIE_NAME } from '../../../src/core/cookies'
import type { EmailTemplateContext } from '../../../src/email'
import { Email, renderEmail } from '../../../src/email'
import { sha256 } from '../../../src/email/crypto'
import { mockProvider, readOAuthCookie, setup } from '../../handler'
import { linkAccount } from '../../adapters/accounts'

const root = 'https://app.example.com'

describe('sessions that cannot change sign-in methods', () => {
  let allowed: boolean
  let check: (claims: Readonly<Record<string, unknown>>) => boolean
  let sent: EmailTemplateContext[]

  function open() {
    const plugin: GauPlugin<'restricted'> = {
      id: 'restricted',
      session: { canChangeLogins: claims => check(claims) },
    }
    const auth = createAuth({
      adapter: MemoryAdapter(),
      baseURL: root,
      providers: [
        mockProvider,
        { ...mockProvider, id: 'other' },
        Email({
          from: 'app@example.com',
          mode: 'code',
          rateLimit: { total: 100 },
          send: async () => {},
          render: (context) => {
            sent.push(context)
            return renderEmail(context)
          },
        }),
      ],
      plugins: [plugin],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
    })
    return { auth, handler: createHandler(auth) }
  }

  beforeEach(() => {
    setup()
    allowed = true
    check = claims => allowed && claims.restricted !== true
    sent = []
  })

  afterEach(() => vi.restoreAllMocks())

  async function userWithAccounts(auth: ReturnType<typeof open>['auth']) {
    const user = await auth.adapter.createUser({ email: 'person@example.com', emailVerified: true })
    await linkAccount(auth.adapter, { userId: user.id, provider: 'mock', providerAccountId: 'mock-id' })
    await linkAccount(auth.adapter, { userId: user.id, provider: 'other', providerAccountId: 'other-id' })
    return user
  }

  it.each(['cookie', 'bearer', 'bearer handoff'])('refuses to start an OAuth link (%s)', async (kind) => {
    const { auth, handler } = open()
    const user = await userWithAccounts(auth)
    const token = (await auth.issueSession(user.id, { data: { restricted: true } })).token
    const headers: Record<string, string> = kind === 'cookie'
      ? { Cookie: `${SESSION_COOKIE_NAME}=${token}` }
      : { Authorization: `Bearer ${token}` }
    const response = await handler(new Request(`${root}/api/auth/link/mock?redirect=false`, { headers }))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: ErrorCodes.LINKING_NOT_ALLOWED } })
    expect(response.headers.getSetCookie()).toEqual([])
    expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
  })

  it('rechecks the linking session on the OAuth callback and links nothing', async () => {
    const { auth, handler } = open()
    const user = await auth.adapter.createUser({})
    const cookie = `${SESSION_COOKIE_NAME}=${(await auth.issueSession(user.id)).token}`
    const started = await handler(new Request(`${root}/api/auth/link/mock`, { headers: { Cookie: cookie } }))
    const { state } = mockProvider.getAuthorizationUrl.mock.calls[0]![0]
    allowed = false
    const response = await handler(new Request(`${root}/api/auth/callback/mock?code=c&state=${state}`, {
      headers: { Cookie: `${readOAuthCookie(started)}; ${cookie}`, Accept: 'application/json' },
    }))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: ErrorCodes.LINKING_NOT_ALLOWED } })
    expect(mockProvider.validateCallback).not.toHaveBeenCalled()
    expect(await auth.adapter.getAccounts(user.id)).toEqual([])
  })

  it('refuses email link start and completion', async () => {
    const { auth, handler } = open()
    const user = await auth.adapter.createUser({})
    const post = (path: string, body: unknown, token: string) => handler(new Request(`${root}/api/auth/${path}`, {
      method: 'POST',
      headers: { Origin: root, 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }))
    const restricted = (await auth.issueSession(user.id, { data: { restricted: true } })).token
    const refused = await post('link/email', { email: 'new@example.com', clientChallenge: await sha256('proof') }, restricted)
    expect(refused.status).toBe(403)
    expect(sent).toEqual([])

    const ordinary = (await auth.issueSession(user.id)).token
    const { challengeId } = await (await post('link/email', { email: 'new@example.com', clientChallenge: await sha256('proof') }, ordinary)).json()
    allowed = false
    const completed = await post('link/email', { challengeId, code: sent[0]!.code, verifier: 'proof' }, ordinary)
    expect(completed.status).toBe(403)
    expect(await auth.adapter.getAccounts(user.id)).toEqual([])
  })

  it('refuses unlinking', async () => {
    const { auth, handler } = open()
    const user = await userWithAccounts(auth)
    const response = await handler(new Request(`${root}/api/auth/unlink/mock`, {
      method: 'POST',
      headers: { Origin: root, Authorization: `Bearer ${(await auth.issueSession(user.id, { data: { restricted: true } })).token}` },
    }))
    expect(response.status).toBe(403)
    expect(await auth.adapter.getAccounts(user.id)).toHaveLength(2)
  })

  it('refuses signing out everywhere and revokes nothing, but allows a plain sign-out', async () => {
    const { auth, handler } = open()
    const user = await auth.adapter.createUser({})
    const restricted = (await auth.issueSession(user.id, { data: { restricted: true } })).token
    const signOut = (query: string, token: string) => handler(new Request(`${root}/api/auth/signout${query}`, {
      method: 'POST',
      headers: { Origin: root, Authorization: `Bearer ${token}` },
    }))
    const refused = await signOut('?everywhere=true', restricted)
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ error: { code: ErrorCodes.LINKING_NOT_ALLOWED } })
    expect(await auth.validateSession(restricted)).not.toBeNull()
    expect((await auth.adapter.getUser(user.id))?.sessionVersion).toBe(user.sessionVersion)

    expect((await signOut('', restricted)).status).toBe(200)

    const ordinary = (await auth.issueSession(user.id)).token
    expect((await signOut('?everywhere=true', ordinary)).status).toBe(200)
    expect(await auth.validateSession(ordinary)).toBeNull()
  })

  it('fails closed when the check throws, and allows other sessions', async () => {
    const { auth, handler } = open()
    const user = await userWithAccounts(auth)
    const unlink = async () => handler(new Request(`${root}/api/auth/unlink/mock`, {
      method: 'POST',
      headers: { Origin: root, Authorization: `Bearer ${(await auth.issueSession(user.id)).token}` },
    }))
    check = () => {
      throw new Error('policy unavailable')
    }
    const session = await handler(new Request(`${root}/api/auth/session`, {
      headers: { Authorization: `Bearer ${(await auth.issueSession(user.id)).token}` },
    }))
    expect(await session.json()).toMatchObject({ linkProviders: [], accounts: [{ canUnlink: false }, { canUnlink: false }] })
    expect((await unlink()).status).toBe(403)
    check = () => true
    expect((await unlink()).status).toBe(200)
  })
})

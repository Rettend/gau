import type { OAuth2Provider } from '../../src/oauth'
import { describe, expect, it } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters/memory'
import { createAuth } from '../../src/core/createAuth'
import { applySignIn } from '../../src/core/handlers/signIn'
import { createUserWithAccount } from '../adapters/accounts'

const now = () => Math.floor(Date.now() / 1000)
const identity = { provider: 'prov', providerAccountId: 'p1' }

/** Holds the next call of an adapter method until it is released. */
function hold<T extends object>(target: T, method: keyof T) {
  const original = target[method] as (...args: unknown[]) => Promise<unknown>
  const reached = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  target[method] = (async (...args: unknown[]) => {
    target[method] = original as T[keyof T]
    reached.resolve()
    await released.promise
    return original(...args)
  }) as T[keyof T]
  return { reached: reached.promise, release: () => released.resolve() }
}

async function setup() {
  // Accepts an old refresh token again, so both of two refreshes succeed.
  let issued = 1
  const provider: OAuth2Provider<'prov'> = {
    id: 'prov',
    kind: 'oauth2',
    getAuthorizationUrl: async () => new URL('https://provider.test/auth'),
    validateCallback: async () => {
      throw new Error('not used')
    },
    refreshAccessToken: async () => {
      issued += 1
      return { accessToken: `access-${issued}`, refreshToken: `refresh-${issued}`, expiresAt: now() + 3600 }
    },
  }
  const adapter = MemoryAdapter()
  const server = () =>
    createAuth({ adapter, providers: [provider], jwt: { secret: 'test-auth-secret-at-least-32-bytes' } })
  const user = await createUserWithAccount(
    adapter,
    {},
    { ...identity, accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: now() - 10 },
  )
  const stored = async () => (await adapter.getAccounts(user.id))[0]
  return { adapter, server, userId: user.id, stored }
}

describe('overlapping sign-ins and refreshes', () => {
  it('saves the tokens of a sign-in that finishes after a refresh', async () => {
    const { adapter, server, userId, stored } = await setup()
    const auth = server()
    const commit = hold(adapter, 'commitSignIn')
    const tokens = { accessToken: 'sign-in-access', refreshToken: 'sign-in-refresh' }
    const signIn = applySignIn(auth, {
      method: 'oauth',
      request: new Request('https://app.test/callback'),
      providerId: identity.provider,
      providerUser: {
        id: identity.providerAccountId,
        email: null,
        emailVerified: false,
        name: 'Owner',
        avatar: null,
        raw: {},
      },
      tokens,
      accountTokens: tokens,
    })
    await commit.reached

    expect(await auth.getAccessToken(userId, 'prov')).toMatchObject({ accessToken: 'access-2' })
    commit.release()
    expect(await signIn).toMatchObject({ created: false, user: { id: userId } })
    // The sign-in came without an expiry, so the refreshed one must not stay with its access token.
    expect(await stored()).toMatchObject({ ...tokens, expiresAt: null })
  })

  it('keeps the newer tokens when two servers refresh at once', async () => {
    const { adapter, server, userId, stored } = await setup()
    const save = hold(adapter, 'rotateAccount')
    const first = server().getAccessToken(userId, 'prov')
    await save.reached

    expect(await server().getAccessToken(userId, 'prov')).toMatchObject({ accessToken: 'access-3' })
    save.release()
    expect(await first).toMatchObject({ accessToken: 'access-3' })
    expect(await stored()).toMatchObject({ accessToken: 'access-3', refreshToken: 'refresh-3' })
  })
})

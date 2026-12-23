import type { OAuth2Provider } from '../../src/oauth'
import { describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters/memory/index'
import { createAuth } from '../../src/core/createAuth'
import { linkAccount, updateAccount } from '../adapters/accounts'

describe('auth.getAccessToken', () => {
  it('refreshes expired access token and rotates refresh token', async () => {
    const provider: OAuth2Provider<'prov'> = {
      id: 'prov',
      kind: 'oauth2',
      getAuthorizationUrl: vi.fn(async () => new URL('https://example.com/auth')),
      validateCallback: vi.fn(async () => {
        throw new Error('not used')
      }),
      refreshAccessToken: vi.fn(async () => ({
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        tokenType: 'Bearer',
        scope: 'read',
      })),
    }

    const adapter = MemoryAdapter()
    const auth = createAuth({ adapter, providers: [provider], jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' } })

    const user = await auth.adapter.createUser({ email: 't@example.com' })
    const expired = Math.floor(Date.now() / 1000) - 10
    await linkAccount(auth.adapter, { userId: user.id, provider: 'prov', providerAccountId: 'p1', accessToken: 'old', refreshToken: 'r1', expiresAt: expired })

    const updateSpy = vi.spyOn(adapter, 'rotateAccount')

    const result = await auth.getAccessToken(user.id, 'prov')
    expect(result).not.toBeNull()
    expect(result!.accessToken).toBe('new-access')
    expect(provider.refreshAccessToken).toHaveBeenCalledExactlyOnceWith('r1')
    expect(updateSpy).toHaveBeenCalled()

    const accounts = await auth.adapter.getAccounts(user.id)
    const acc = accounts.find(a => a.provider === 'prov')!
    expect(acc.accessToken).toBe('new-access')
    expect(acc.refreshToken).toBe('new-refresh')
  })

  it('returns current token when not expired and does not call refresh', async () => {
    const provider: OAuth2Provider<'prov'> = {
      id: 'prov',
      kind: 'oauth2',
      getAuthorizationUrl: vi.fn(async () => new URL('https://example.com/auth')),
      validateCallback: vi.fn(async () => { throw new Error('not used') }),
    }
    const adapter = MemoryAdapter()
    const auth = createAuth({ adapter, providers: [provider], jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' } })

    const user = await auth.adapter.createUser({ email: 'u@example.com' })
    const future = Math.floor(Date.now() / 1000) + 3600
    await linkAccount(auth.adapter, { userId: user.id, provider: 'prov', providerAccountId: 'p1', accessToken: 'alive', expiresAt: future })

    const result = await auth.getAccessToken(user.id, 'prov')
    expect(result).toEqual({ accessToken: 'alive', expiresAt: future })
  })

  function refreshingAuth(refresh: () => Promise<{ accessToken: string, refreshToken?: string, expiresAt?: number }>) {
    const provider: OAuth2Provider<'prov'> = {
      id: 'prov',
      kind: 'oauth2',
      getAuthorizationUrl: vi.fn(async () => new URL('https://example.com/auth')),
      validateCallback: vi.fn(async () => { throw new Error('not used') }),
      refreshAccessToken: vi.fn(refresh),
    }
    const adapter = MemoryAdapter()
    const auth = createAuth({ adapter, providers: [provider], jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' } })
    return { auth, adapter, provider }
  }

  async function linkWithExpiry(auth: ReturnType<typeof refreshingAuth>['auth'], expiresAt: number) {
    const user = await auth.adapter.createUser({ email: 'p@example.com' })
    await linkAccount(auth.adapter, { userId: user.id, provider: 'prov', providerAccountId: 'p1', accessToken: 'old', refreshToken: 'r1', expiresAt })
    return user.id
  }

  const now = () => Math.floor(Date.now() / 1000)

  it('refreshes a token that expires within the next 60 seconds', async () => {
    const { auth, provider } = refreshingAuth(async () => ({ accessToken: 'new-access', expiresAt: now() + 3600 }))
    const userId = await linkWithExpiry(auth, now() + 30)
    expect(await auth.getAccessToken(userId, 'prov')).toMatchObject({ accessToken: 'new-access' })
    expect(provider.refreshAccessToken).toHaveBeenCalledOnce()
  })

  it('does not refresh a token that expires later than 60 seconds from now', async () => {
    const { auth, provider } = refreshingAuth(async () => ({ accessToken: 'new-access' }))
    const expiresAt = now() + 120
    const userId = await linkWithExpiry(auth, expiresAt)
    expect(await auth.getAccessToken(userId, 'prov')).toEqual({ accessToken: 'old', expiresAt })
    expect(provider.refreshAccessToken).not.toHaveBeenCalled()
  })

  it('shares one refresh between concurrent calls for the same user and provider', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const { auth, adapter, provider } = refreshingAuth(async () => {
      await gate
      return { accessToken: 'new-access', refreshToken: 'r2', expiresAt: now() + 3600 }
    })
    const updateSpy = vi.spyOn(adapter, 'rotateAccount')
    const userId = await linkWithExpiry(auth, now() - 10)

    const calls = [auth.getAccessToken(userId, 'prov'), auth.getAccessToken(userId, 'prov'), auth.getAccessToken(userId, 'prov')]
    release()
    const results = await Promise.all(calls)
    expect(results.map(result => result?.accessToken)).toEqual(['new-access', 'new-access', 'new-access'])
    expect(results[0]).not.toBe(results[1])
    expect(provider.refreshAccessToken).toHaveBeenCalledExactlyOnceWith('r1')
    expect(updateSpy).toHaveBeenCalledOnce()

    // A later call reads the rotated tokens instead of reusing the finished refresh.
    await updateAccount(auth.adapter, { userId, provider: 'prov', providerAccountId: 'p1', expiresAt: now() - 10 })
    await auth.getAccessToken(userId, 'prov')
    expect(provider.refreshAccessToken).toHaveBeenLastCalledWith('r2')
    expect(provider.refreshAccessToken).toHaveBeenCalledTimes(2)
  })

  it('does not share a pending rotation with a replacement account or give the old caller its token', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { auth, adapter } = refreshingAuth(async () => {
      started.resolve()
      await release.promise
      return { accessToken: 'stale' }
    })
    const userId = await linkWithExpiry(auth, now() + 30)
    const pending = auth.getAccessToken(userId, 'prov')
    await started.promise
    await linkAccount(adapter, { userId, provider: 'other', providerAccountId: 'other-id' })
    await adapter.unlinkAccount({ userId, provider: 'prov', providerAccountId: 'p1', loginProviders: ['other'] })
    await linkAccount(adapter, { userId, provider: 'prov', providerAccountId: 'p2', accessToken: 'replacement' })
    const next = auth.getAccessToken(userId, 'prov')
    release.resolve()
    expect(await pending).toBeNull()
    expect(await next).toMatchObject({ accessToken: 'replacement' })
  })

  it('uses the newer credentials when a sign-in wins a race against rotation', async () => {
    const { auth, adapter } = refreshingAuth(async () => {
      await updateAccount(adapter, { provider: 'prov', providerAccountId: 'p1', userId, accessToken: 'newer', refreshToken: 'r2', expiresAt: now() + 600 })
      return { accessToken: 'stale', refreshToken: 'stale-refresh' }
    })
    const userId = await linkWithExpiry(auth, now() - 10)
    expect(await auth.getAccessToken(userId, 'prov')).toMatchObject({ accessToken: 'newer' })
    expect((await adapter.getAccounts(userId))[0]?.refreshToken).toBe('r2')
  })

  it('rechecks expiry after a failed provider call', async () => {
    vi.useFakeTimers()
    try {
      const { auth } = refreshingAuth(async () => {
        vi.advanceTimersByTime(31_000)
        throw new Error('timed out')
      })
      expect(await auth.getAccessToken(await linkWithExpiry(auth, now() + 30), 'prov')).toBeNull()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('rejects ambiguous provider rows instead of using the first', async () => {
    const { auth, adapter, provider } = refreshingAuth(async () => ({ accessToken: 'new' }))
    const userId = await linkWithExpiry(auth, now() + 30)
    const [account] = await adapter.getAccounts(userId)
    vi.spyOn(adapter, 'getAccounts').mockResolvedValue([account!, { ...account!, providerAccountId: 'duplicate' }])
    expect(await auth.getAccessToken(userId, 'prov')).toBeNull()
    expect(provider.refreshAccessToken).not.toHaveBeenCalled()
  })

  it('keeps refreshes for different users separate', async () => {
    const { auth, provider } = refreshingAuth(async () => ({ accessToken: 'new-access', expiresAt: now() + 3600 }))
    const first = await linkWithExpiry(auth, now() - 10)
    const other = await auth.adapter.createUser({ email: 'q@example.com' })
    await linkAccount(auth.adapter, { userId: other.id, provider: 'prov', providerAccountId: 'p2', accessToken: 'old', refreshToken: 'r2', expiresAt: now() - 10 })
    await Promise.all([auth.getAccessToken(first, 'prov'), auth.getAccessToken(other.id, 'prov')])
    expect(provider.refreshAccessToken).toHaveBeenCalledTimes(2)
  })

  it('returns the current token when a refresh fails before it expires', async () => {
    const { auth } = refreshingAuth(async () => { throw new Error('refresh failed') })
    const expiresAt = now() + 30
    const userId = await linkWithExpiry(auth, expiresAt)
    expect(await auth.getAccessToken(userId, 'prov')).toEqual({ accessToken: 'old', expiresAt })
  })

  it('returns null when a refresh fails after the token expired', async () => {
    const { auth } = refreshingAuth(async () => { throw new Error('refresh failed') })
    const userId = await linkWithExpiry(auth, now() - 10)
    expect(await auth.getAccessToken(userId, 'prov')).toBeNull()
  })

  it('returns null for an expired token without a refresh token, and for unknown providers', async () => {
    const { auth, provider } = refreshingAuth(async () => ({ accessToken: 'new-access' }))
    const user = await auth.adapter.createUser({ email: 'p@example.com' })
    await linkAccount(auth.adapter, { userId: user.id, provider: 'prov', providerAccountId: 'p1', accessToken: 'old', expiresAt: now() - 10 })
    expect(await auth.getAccessToken(user.id, 'prov')).toBeNull()
    expect(await auth.getAccessToken(user.id, 'missing' as 'prov')).toBeNull()
    expect(provider.refreshAccessToken).not.toHaveBeenCalled()
  })
})

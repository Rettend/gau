import { describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters/memory'
import { createAuth } from '../../src'
import { createRequestSessionCache } from '../../src/core/serverSession'

function createAuthStub(overrides: Record<string, unknown> = {}) {
  return {
    providerMap: new Map([['github', {}], ['google', {}]]),
    plugins: [],
    cookieOptions: {},
    development: false,
    linking: { preventUnlink: [] },
    validateSession: vi.fn(),
    ...overrides,
  } as any
}

describe('request session cache', () => {
  it('gives a signed-out request a null server session and a client session with the providers', async () => {
    const auth = createAuthStub()
    const cache = createRequestSessionCache(auth, new Request('http://localhost'))

    await expect(cache.getServerSession()).resolves.toBeNull()
    await expect(cache.getSession()).resolves.toEqual({
      user: null,
      session: null,
      accounts: null,
      providers: ['github', 'google'],
      linkProviders: [],
    })
    expect(auth.validateSession).not.toHaveBeenCalled()
  })

  it('gives a null server session for a token that no longer validates', async () => {
    const auth = createAuthStub({ validateSession: vi.fn().mockResolvedValue(null) })
    const cache = createRequestSessionCache(auth, new Request('http://localhost', {
      headers: { Authorization: 'Bearer stale' },
    }))

    await expect(cache.getServerSession()).resolves.toBeNull()
    await expect(cache.getSession()).resolves.toMatchObject({ user: null })
    expect(auth.validateSession).toHaveBeenCalledOnce()
  })

  it('propagates an adapter failure to both helpers instead of returning a guest', async () => {
    const adapter = MemoryAdapter()
    const auth = createAuth({ adapter, providers: [], jwt: { secret: 'test-auth-secret-at-least-32-bytes' } })
    const user = await adapter.createUser({})
    const { token } = await auth.issueSession(user.id)
    const error = new Error('Database unavailable')
    const lookup = vi.spyOn(adapter, 'getUserAndAccounts').mockRejectedValue(error)
    const cache = createRequestSessionCache(auth, new Request('https://app.test/', {
      headers: { Authorization: `Bearer ${token}` },
    }))

    const failure = { code: 'SESSION_VALIDATION_FAILED', cause: error }
    await expect(cache.getSession()).rejects.toMatchObject(failure)
    await expect(cache.getServerSession()).rejects.toMatchObject(failure)
    expect(lookup).toHaveBeenCalledOnce()
  })

  it('shares one validation pass between cached server and client sessions', async () => {
    const auth = createAuthStub({
      validateSession: vi.fn().mockResolvedValue({
        user: { id: '1' },
        session: { internal: 'private', sub: '1', iat: 111, exp: 222 },
        accounts: [{ provider: 'github', providerAccountId: '123', accessToken: 'secret-token' }],
      }),
    })

    const cache = createRequestSessionCache(auth, new Request('http://localhost', {
      headers: { Authorization: 'Bearer token-1' },
    }))

    const serverSession = await cache.getServerSession()
    const sameServerSession = await cache.getServerSession()
    const clientSession = await cache.getSession()

    expect(serverSession).toBe(sameServerSession)
    expect(serverSession).not.toHaveProperty('providers')
    expect(clientSession.session).toEqual({ sub: '1', iat: 111, exp: 222 })
    expect(clientSession.session).not.toHaveProperty('id')
    expect(clientSession.accounts).toEqual([{ provider: 'github', providerAccountId: '123', canUnlink: false }])
    expect(clientSession.providers).toEqual(['github', 'google'])
    expect(auth.validateSession).toHaveBeenCalledTimes(1)
    expect(auth.validateSession).toHaveBeenCalledWith('token-1')
  })
})

import type { Auth } from '../../../src/core/createAuth'
import type { OAuth2Provider } from '../../../src/oauth'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters'
import { bindOAuthCallback, STATE } from '../../handler'
import { createAuth } from '../../../src/core/createAuth'
import { handleCallback } from '../../../src/core/handlers/callback'
import { linkAccount } from '../../adapters/accounts'

describe('callback updates existing account tokens', () => {
  let auth: Auth

  const provider: OAuth2Provider<'mock'> = {
    id: 'mock',
    kind: 'oauth2',
    getAuthorizationUrl: vi.fn(async () => new URL('https://example.com/auth')),
    validateCallback: vi.fn(async () => ({
      user: { id: 'prov-user', name: 'P', email: 'p@example.com', emailVerified: true, avatar: null, raw: {} },
      tokens: {
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        idToken: 'new-id',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        scope: 'read',
        tokenType: 'Bearer',
      },
    })),
  }

  beforeEach(async () => {
    const adapter = MemoryAdapter()
    auth = createAuth({ adapter, providers: [provider], jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' } })
    const user = await auth.adapter.createUser({ email: 'p@example.com' })
    await linkAccount(auth.adapter, {
      userId: user.id,
      provider: 'mock',
      providerAccountId: 'prov-user',
      accessToken: 'old',
      refreshToken: 'old-refresh',
      expiresAt: Math.floor(Date.now() / 1000) - 10,
      tokenType: 'OldBearer',
      scope: 'old-scope',
      idToken: 'old-id',
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('updates account tokens for already linked account', async () => {
    const state = STATE
    const req = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, req, { callbackUri: 'uri' })
    const res = await handleCallback(req as any, auth, 'mock')
    expect(res.status).toBe(302)

    const accounts = await auth.adapter.getAccounts((await auth.adapter.getUserByEmail('p@example.com'))!.id)
    const acc = accounts.find(a => a.provider === 'mock')!
    expect(acc.accessToken).toBe('new-access')
    expect(acc.refreshToken).toBe('new-refresh')
    expect(acc.idToken).toBe('new-id')
  })

  it('keeps stored token fields the provider leaves out, except the expiry of the old access token', async () => {
    ;(provider.validateCallback as any).mockResolvedValueOnce({
      user: { id: 'prov-user', name: 'P', email: 'p@example.com', emailVerified: true, avatar: null, raw: {} },
      tokens: { accessToken: 'new-access' },
    })

    const state = STATE
    const req = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, req, { callbackUri: 'uri' })

    const res = await handleCallback(req as any, auth, 'mock')
    expect(res.status).toBe(302)

    const accounts = await auth.adapter.getAccounts((await auth.adapter.getUserByEmail('p@example.com'))!.id)
    const acc = accounts.find(a => a.provider === 'mock')!
    expect(acc.accessToken).toBe('new-access')
    expect(acc.refreshToken).toBe('old-refresh')
    expect(acc.expiresAt).toBeNull()
    expect(acc.tokenType).toBe('OldBearer')
    expect(acc.scope).toBe('old-scope')
    expect(acc.idToken).toBe('old-id')
  })

  it('preserves the stored access token when the provider leaves it out', async () => {
    ;(provider.validateCallback as any).mockResolvedValueOnce({
      user: { id: 'prov-user', name: 'P', email: 'p@example.com', emailVerified: true, avatar: null, raw: {} },
      tokens: { refreshToken: 'new-refresh', idToken: 'new-id', scope: 'read', tokenType: 'Bearer' },
    })

    const state = STATE
    const req = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, req, { callbackUri: 'uri' })

    const res = await handleCallback(req as any, auth, 'mock')
    expect(res.status).toBe(302)

    const accounts = await auth.adapter.getAccounts((await auth.adapter.getUserByEmail('p@example.com'))!.id)
    const acc = accounts.find(a => a.provider === 'mock')!
    expect(acc.accessToken).toBe('old')
    expect(acc.refreshToken).toBe('new-refresh')
    expect(acc.idToken).toBe('new-id')
  })

  it('preserves the stored access token when the provider returns null', async () => {
    ;(provider.validateCallback as any).mockResolvedValueOnce({
      user: { id: 'prov-user', name: 'P', email: 'p@example.com', emailVerified: true, avatar: null, raw: {} },
      tokens: { accessToken: null, refreshToken: 'new-refresh', idToken: 'new-id', scope: 'read', tokenType: 'Bearer' },
    })

    const state = STATE
    const req = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, req, { callbackUri: 'uri' })

    const res = await handleCallback(req as any, auth, 'mock')
    expect(res.status).toBe(302)

    const accounts = await auth.adapter.getAccounts((await auth.adapter.getUserByEmail('p@example.com'))!.id)
    const acc = accounts.find(a => a.provider === 'mock')!
    expect(acc.accessToken).toBe('old')
    expect(acc.refreshToken).toBe('new-refresh')
    expect(acc.idToken).toBe('new-id')
  })

  it('keeps stored values when the provider returns nullish ones, except the expiry', async () => {
    ;(provider.validateCallback as any).mockResolvedValueOnce({
      user: { id: 'prov-user', name: 'P', email: 'p@example.com', emailVerified: true, avatar: null, raw: {} },
      tokens: { accessToken: 'new-access', refreshToken: 'new-refresh', idToken: 'new-id', expiresAt: undefined, scope: null, tokenType: null },
    })

    const state = STATE
    const req = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, req, { callbackUri: 'uri' })

    const res = await handleCallback(req as any, auth, 'mock')
    expect(res.status).toBe(302)

    const accounts = await auth.adapter.getAccounts((await auth.adapter.getUserByEmail('p@example.com'))!.id)
    const acc = accounts.find(a => a.provider === 'mock')!
    expect(acc.accessToken).toBe('new-access')
    expect(acc.refreshToken).toBe('new-refresh')
    expect(acc.expiresAt).toBeNull()
    expect(acc.tokenType).toBe('OldBearer')
    expect(acc.scope).toBe('old-scope')
    expect(acc.idToken).toBe('new-id')
  })
})

import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters'
import { SESSION_COOKIE_NAME } from '../../../src/core/cookies'
import { createAuth } from '../../../src/core/createAuth'
import { ErrorCodes } from '../../../src/core/errors'
import { handleCallback } from '../../../src/core/handlers/callback'
import { bindOAuthCallback, mockProvider, STATE } from '../../handler'
import { linkAccount } from '../../adapters/accounts'

describe('callback linking options', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockProvider.validateCallback.mockResolvedValue({
      user: { id: 'provider-user-id', name: 'Provider User', email: 'user@provider.com', emailVerified: true, avatar: 'https://avatar.url', raw: {} },
      tokens: {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        idToken: 'id-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        scope: 'read',
        tokenType: 'Bearer',
      },
    })
  })

  it('rejects linking a second account of the same provider until the first is unlinked', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
    })
    const existing = await auth.adapter.createUser({ email: 'user@provider.com' })
    await linkAccount(auth.adapter, { userId: existing.id, provider: 'mock', providerAccountId: 'first-account', accessToken: 'first' })
    const sessionToken = (await auth.issueSession(existing.id)).token

    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { linkUserId: existing.id }, `${SESSION_COOKIE_NAME}=${sessionToken}`)
    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(409)
    const body = await response.text()
    expect(body).toContain(ErrorCodes.ACCOUNT_ALREADY_LINKED)
    expect(body).toContain('Unlink the current account for this provider before linking another.')
    expect(await auth.adapter.getUserByAccount('mock', 'provider-user-id')).toBeNull()
    expect((await auth.adapter.getAccounts(existing.id)).map(account => account.providerAccountId)).toEqual(['first-account'])
  })

  it('rejects a signed-out sign-in that would link a second account of the provider by verified email', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
    })
    const existing = await auth.adapter.createUser({ email: 'user@provider.com', emailVerified: true })
    await linkAccount(auth.adapter, { userId: existing.id, provider: 'mock', providerAccountId: 'first-account', accessToken: 'first' })

    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request)
    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(409)
    expect(await response.text()).toContain(ErrorCodes.EMAIL_ALREADY_EXISTS)
    expect(await auth.adapter.getUserByAccount('mock', 'provider-user-id')).toBeNull()
    expect((await auth.adapter.getAccounts(existing.id)).map(account => account.providerAccountId)).toEqual(['first-account'])
  })

  it('re-links the same account of a provider', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
    })
    const existing = await auth.adapter.createUser({ email: 'user@provider.com' })
    await linkAccount(auth.adapter, { userId: existing.id, provider: 'mock', providerAccountId: 'provider-user-id', accessToken: 'old' })
    const sessionToken = (await auth.issueSession(existing.id)).token

    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { linkUserId: existing.id }, `${SESSION_COOKIE_NAME}=${sessionToken}`)
    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(302)
    expect(await auth.adapter.getAccounts(existing.id)).toMatchObject([{ providerAccountId: 'provider-user-id', accessToken: 'access-token' }])
  })

  it('rejects linking when emails differ and allowDifferentEmails is false', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      linking: { allowDifferentEmails: false },
    })

    // existing user has different email
    const existing = await auth.adapter.createUser({ email: 'primary@site.com', name: null, image: null })
    const sessionToken = (await auth.issueSession(existing.id)).token

    // provider returns different email
    mockProvider.validateCallback.mockResolvedValueOnce({
      user: { id: 'provider-user-id', name: 'Provider User', email: 'other@provider.com', emailVerified: true, avatar: 'https://avatar.url', raw: {} },
      tokens: {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        idToken: 'id-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        scope: 'read',
        tokenType: 'Bearer',
      },
    })

    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { linkUserId: existing.id }, `${SESSION_COOKIE_NAME}=${sessionToken}`)

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(400)
    expect(await response.text()).toContain(ErrorCodes.EMAIL_MISMATCH)

    const linked = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(linked).toBeNull()
  })

  it('allows linking when emails differ by default (allowDifferentEmails=true)', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
    })

    const existing = await auth.adapter.createUser({ email: 'primary@site.com' })
    const sessionToken = (await auth.issueSession(existing.id)).token

    mockProvider.validateCallback.mockResolvedValueOnce({
      user: { id: 'provider-user-id', name: 'Provider User', email: 'other@provider.com', emailVerified: true, avatar: 'https://avatar.url', raw: {} },
      tokens: {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        idToken: 'id-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        scope: 'read',
        tokenType: 'Bearer',
      },
    })

    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { linkUserId: existing.id }, `${SESSION_COOKIE_NAME}=${sessionToken}`)

    const response = await handleCallback(request, auth, 'mock')
    expect([200, 302]).toContain(response.status)

    const linked = await auth.adapter.getUserByAccount('mock', 'provider-user-id')
    expect(linked?.id).toBe(existing.id)
  })

  it('reuses the linking session across the callback flow', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
    })

    const existing = await auth.adapter.createUser({ email: 'user@provider.com' })
    const sessionToken = (await auth.issueSession(existing.id)).token
    const validateSessionSpy = vi.spyOn(auth, 'validateSession')

    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { linkUserId: existing.id }, `${SESSION_COOKIE_NAME}=${sessionToken}`)

    const response = await handleCallback(request, auth, 'mock')
    expect([200, 302]).toContain(response.status)
    expect(validateSessionSpy).toHaveBeenCalledTimes(1)
  })

  it('updates missing name/image when updateUserInfoOnLink is true', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      linking: { updateUserInfoOnLink: true },
    })

    const existing = await auth.adapter.createUser({ email: 'user@provider.com', name: null, image: null, emailVerified: false })
    const sessionToken = (await auth.issueSession(existing.id)).token

    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { linkUserId: existing.id }, `${SESSION_COOKIE_NAME}=${sessionToken}`)

    const response = await handleCallback(request, auth, 'mock')
    expect([200, 302]).toContain(response.status)

    const updated = await auth.adapter.getUser(existing.id)
    expect(updated?.name).toBe('Provider User')
    expect(updated?.image).toBe('https://avatar.url')
  })

  it('fills missing fields even when updateUserInfoOnLink is false', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      linking: { updateUserInfoOnLink: false },
    })

    const existing = await auth.adapter.createUser({ email: 'user@provider.com', name: null, image: null })
    const sessionToken = (await auth.issueSession(existing.id)).token

    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { linkUserId: existing.id }, `${SESSION_COOKIE_NAME}=${sessionToken}`)

    const response = await handleCallback(request, auth, 'mock')
    expect([200, 302]).toContain(response.status)

    const updated = await auth.adapter.getUser(existing.id)
    expect(updated?.name).toBe('Provider User')
    expect(updated?.image).toBe('https://avatar.url')
  })

  it('overwrites name/image when updateUserInfoOnLink is true', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      linking: { updateUserInfoOnLink: true },
    })

    const existing = await auth.adapter.createUser({ email: 'user@provider.com', name: 'Old', image: 'old.png', emailVerified: false })
    const sessionToken = (await auth.issueSession(existing.id)).token

    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request, { linkUserId: existing.id }, `${SESSION_COOKIE_NAME}=${sessionToken}`)

    const response = await handleCallback(request, auth, 'mock')
    expect([200, 302]).toContain(response.status)

    const updated = await auth.adapter.getUser(existing.id)
    expect(updated?.name).toBe('Provider User')
    expect(updated?.image).toBe('https://avatar.url')
    // emailVerified should be lifted since provider email matches and is verified
    expect(updated?.emailVerified).toBe(true)
  })
})

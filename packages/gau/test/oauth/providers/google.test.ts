import { describe, expect, it, vi } from 'vite-plus/test'
import { Google } from '../../../src/oauth/providers/google'
import { authorizationContext, callbackContext } from '../provider.fixture'

const mockTokenData = { access_token: 'test_access_token', expires_in: 3600, refresh_token: 'test_refresh_token' }
const mockUser = { sub: '1234567890', name: 'Test User', email: 'test@example.com', email_verified: true, picture: 'https://example.com/avatar.png' }

vi.stubGlobal('fetch', vi.fn((url: string) => {
  if (url.includes('openidconnect.googleapis.com/v1/userinfo')) {
    return Promise.resolve(new Response(JSON.stringify(mockUser), {
      headers: { 'Content-Type': 'application/json' },
    }))
  }
  if (url === 'https://oauth2.googleapis.com/token')
    return Promise.resolve(Response.json(mockTokenData))
  return Promise.reject(new Error(`Unhandled fetch mock for ${url}`))
}))

describe('google Provider', () => {
  const provider = Google({
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    redirectUri: 'http://localhost:5173/api/auth/callback/google',
    params: { access_type: 'offline', prompt: 'consent' },
  })

  it('should create an authorization URL', async () => {
    const url = await provider.getAuthorizationUrl(authorizationContext(provider.redirectUri))
    expect(url.toString()).toContain('https://accounts.google.com/o/oauth2/v2/auth')
    expect(url.searchParams.get('client_id')).toBe('test-client-id')
    expect(url.searchParams.get('redirect_uri')).toBe(provider.redirectUri)
    expect(url.searchParams.get('scope')).toBe('openid email profile')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
  })

  it('merges provider params with per-call params', async () => {
    const url = await provider.getAuthorizationUrl({
      ...authorizationContext(provider.redirectUri),
      params: { prompt: 'select_account', login_hint: 'user@example.com' },
    })

    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('select_account')
    expect(url.searchParams.get('login_hint')).toBe('user@example.com')
  })

  it('should validate the callback and return user data', async () => {
    const { user, tokens } = await provider.validateCallback(callbackContext(provider.redirectUri))

    expect(tokens).toMatchObject({ accessToken: 'test_access_token', refreshToken: 'test_refresh_token', expiresAt: expect.any(Number) })
    expect(user.id).toBe('1234567890')
    expect(user.name).toBe('Test User')
    expect(user.email).toBe('test@example.com')
    expect(user.emailVerified).toBe(false)
    expect(user.avatar).toBe('https://example.com/avatar.png')
    expect(user.raw).toEqual(mockUser)
  })

  it.each([
    ['member@GMAIL.com', undefined, true, true],
    ['member@gmail.com', undefined, 'true', false],
    ['member@gmail.com.example', undefined, true, false],
    ['member@example.org', 'example.org', true, true],
    ['member@example.org', 'example.org', false, false],
    ['member@example.org', '  ', true, false],
    ['member@example.org', true, true, false],
    [null, 'example.org', true, false],
  ])('checks Google authority for %s with hd %j and email_verified %j', async (email, hd, verified, expected) => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(mockTokenData)).mockResolvedValueOnce(Response.json({ ...mockUser, email, hd, email_verified: verified }))
    const { user } = await provider.validateCallback(callbackContext(provider.redirectUri))
    expect(user).toMatchObject({ email, emailVerified: expected })
  })

  it('refuses an error response instead of reading it as a profile', async () => {
    ;(fetch as any).mockResolvedValueOnce(Response.json(mockTokenData)).mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_token', sub: 'abc' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    }))

    await expect(provider.validateCallback(callbackContext(provider.redirectUri))).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
  })

  it.each([
    ['without a subject', { name: 'No Sub' }],
    ['with a blank subject', { sub: '' }],
    ['with a numeric subject', { sub: 1234567890 }],
  ])('refuses a successful response %s', async (_name, body) => {
    ;(fetch as any).mockResolvedValueOnce(Response.json(mockTokenData)).mockResolvedValueOnce(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }))

    await expect(provider.validateCallback(callbackContext(provider.redirectUri))).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
  })
})

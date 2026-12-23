import { describe, expect, it, vi } from 'vite-plus/test'
import { Discord } from '../../../src/oauth/providers/discord'
import { authorizationContext, callbackContext } from '../provider.fixture'

const mockTokenData = { access_token: 'test_access_token', expires_in: 3600, refresh_token: 'test_refresh_token' }

const mockUser = {
  id: '1234567890',
  username: 'TestUser',
  discriminator: '0001',
  avatar: 'avatarhash',
  email: 'public@example.com',
  verified: true,
}

vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
  if ((init?.body as URLSearchParams | undefined)?.get('grant_type') === 'authorization_code')
    return Promise.resolve(Response.json(mockTokenData))
  if (typeof url === 'string' && url.includes('/users/@me')) {
    return Promise.resolve(new Response(JSON.stringify(mockUser), {
      headers: { 'Content-Type': 'application/json' },
    }))
  }
  if (typeof url === 'string' && url.includes('/oauth2/token')) {
    const json = {
      access_token: 'new_access_token',
      token_type: 'Bearer',
      scope: 'identify email',
      expires_in: 3600,
      refresh_token: 'new_refresh_token',
    }
    return Promise.resolve(new Response(JSON.stringify(json), {
      headers: { 'Content-Type': 'application/json' },
    }))
  }
  return Promise.reject(new Error(`Unhandled fetch mock for ${url}`))
}))

describe('discord Provider', () => {
  const provider = Discord({
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    params: { prompt: 'consent' },
  })

  it('should create an authorization URL', async () => {
    const url = await provider.getAuthorizationUrl(authorizationContext())
    expect(url.toString()).toContain('https://discord.com/api/v10/oauth2/authorize')
    expect(url.searchParams.get('scope')).toBe('identify email')
    expect(url.searchParams.get('prompt')).toBe('consent')
  })

  it('merges provider params with per-call params', async () => {
    const url = await provider.getAuthorizationUrl({
      ...authorizationContext(),
      params: { prompt: 'none', permissions: '8' },
    })

    expect(url.searchParams.get('prompt')).toBe('none')
    expect(url.searchParams.get('permissions')).toBe('8')
  })

  it('should validate the callback and return user data', async () => {
    const { user, tokens } = await provider.validateCallback(callbackContext())

    expect(tokens).toMatchObject({ accessToken: 'test_access_token', refreshToken: 'test_refresh_token', expiresAt: expect.any(Number) })
    expect(user.id).toBe(mockUser.id)
    expect(user.name).toBe(mockUser.username)
    expect(user.email).toBe('public@example.com')
    expect(user.emailVerified).toBe(true)
    expect(user.avatar).toBe(`https://cdn.discordapp.com/avatars/${mockUser.id}/${mockUser.avatar}.png`)
    expect(user.raw).toEqual(mockUser)
  })

  it('uses the display name over the username', async () => {
    ;(fetch as any).mockResolvedValueOnce(Response.json(mockTokenData)).mockResolvedValueOnce(Response.json({ ...mockUser, global_name: 'Test Display' }))

    const { user } = await provider.validateCallback(callbackContext())
    expect(user.name).toBe('Test Display')
    expect(fetch).toHaveBeenLastCalledWith('https://discord.com/api/v10/users/@me', expect.anything())
  })

  it('refuses an error response instead of reading it as a profile', async () => {
    ;(fetch as any).mockResolvedValueOnce(Response.json(mockTokenData)).mockResolvedValueOnce(new Response(JSON.stringify({ message: '401: Unauthorized', code: 0, id: 'abc' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    }))

    await expect(provider.validateCallback(callbackContext())).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
  })

  it.each([
    ['without an id', { username: 'NoId' }],
    ['with a blank id', { id: '' }],
    ['with a numeric id', { id: 1234567890 }],
  ])('refuses a successful response %s', async (_name, body) => {
    ;(fetch as any).mockResolvedValueOnce(Response.json(mockTokenData)).mockResolvedValueOnce(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }))

    await expect(provider.validateCallback(callbackContext())).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
  })

  it('refreshAccessToken returns rotated tokens and computes expiresAt', async () => {
    const refreshed = await provider.refreshAccessToken!('old_refresh_token')
    expect(refreshed.accessToken).toBe('new_access_token')
    expect(refreshed.refreshToken).toBe('new_refresh_token')
    expect(typeof refreshed.expiresAt === 'number' || refreshed.expiresAt === null).toBe(true)
    expect(refreshed.tokenType).toBe('Bearer')
    expect(refreshed.scope).toBe('identify email')
  })

  it('refreshAccessToken falls back to previous refresh token when not returned', async () => {
    void (fetch as any).mockImplementationOnce((url: string) => {
      if (url.includes('/oauth2/token')) {
        const json = {
          access_token: 'another_access_token',
          token_type: 'Bearer',
          scope: 'identify email',
          expires_in: 1800,
        }
        return Promise.resolve(new Response(JSON.stringify(json), {
          headers: { 'Content-Type': 'application/json' },
        }))
      }
      return Promise.reject(new Error(`Unhandled fetch mock for ${url}`))
    })

    const refreshed = await provider.refreshAccessToken!('previous_refresh')
    expect(refreshed.accessToken).toBe('another_access_token')
    expect(refreshed.refreshToken).toBe('previous_refresh')
  })
})

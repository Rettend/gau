import { describe, expect, it, vi } from 'vite-plus/test'
import { Facebook } from '../../../src/oauth/providers/facebook'
import { authorizationContext, callbackContext } from '../provider.fixture'

const mockTokenData = { access_token: 'test_access_token', expires_in: 3600, refresh_token: 'test_refresh_token' }

const mockUser = {
  id: '123',
  name: 'Test User',
  email: 'public@example.com',
  picture: { data: { url: 'https://example.com/avatar.png' } },
}

vi.stubGlobal('fetch', vi.fn((url: string) => {
  if (url === 'https://graph.facebook.com/oauth/access_token')
    return Promise.resolve(Response.json(mockTokenData))
  if (url.startsWith('https://graph.facebook.com/me')) {
    return Promise.resolve(new Response(JSON.stringify(mockUser), {
      headers: { 'Content-Type': 'application/json' },
    }))
  }
  return Promise.reject(new Error(`Unhandled fetch mock for ${url}`))
}))

describe('facebook Provider', () => {
  const provider = Facebook({
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    params: { display: 'page', auth_type: 'reauthenticate' },
  })

  it('should create an authorization URL', async () => {
    const url = await provider.getAuthorizationUrl(authorizationContext())
    expect(url.toString()).toContain('https://www.facebook.com/dialog/oauth')
    expect(url.searchParams.get('scope')).toBe('email public_profile')
    expect(url.searchParams.get('display')).toBe('page')
    expect(url.searchParams.get('auth_type')).toBe('reauthenticate')
  })

  it('should validate the callback and return user data', async () => {
    const { user, tokens } = await provider.validateCallback(callbackContext())

    expect(tokens).toMatchObject({ accessToken: 'test_access_token', refreshToken: 'test_refresh_token', expiresAt: expect.any(Number) })
    expect(user.id).toBe('123')
    expect(user.name).toBe('Test User')
    expect(user.email).toBe('public@example.com')
    expect(user.emailVerified).toBe(false)
    expect(user.avatar).toBe('https://example.com/avatar.png')
    expect(user.raw).toEqual(mockUser)
  })

  it('applies default scopes and allows extra params', async () => {
    const url = await provider.getAuthorizationUrl({ ...authorizationContext(), params: { display: 'popup' } })
    expect(url.toString()).toContain('https://www.facebook.com/dialog/oauth')
    expect(url.searchParams.get('scope')).toBe('email public_profile')
    expect(url.searchParams.get('display')).toBe('popup')
    expect(url.searchParams.get('auth_type')).toBe('reauthenticate')
  })

  it('refuses an error response instead of reading it as a profile', async () => {
    ;(fetch as any).mockResolvedValueOnce(Response.json(mockTokenData)).mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Invalid OAuth access token.', code: 190 } }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    }))

    const error = await provider.validateCallback(callbackContext()).catch(e => e)
    expect(error).toMatchObject({ name: 'GauError', code: 'TOKEN_INVALID' })
    expect(error.message).not.toContain('Invalid OAuth')
  })

  it.each([
    ['an object without an id', { name: 'No Id' }],
    ['a null id', { id: null }],
    ['a blank id', { id: '  ' }],
    ['a numeric id', { id: 123 }],
  ])('refuses a successful response with %s', async (_name, body) => {
    ;(fetch as any).mockResolvedValueOnce(Response.json(mockTokenData)).mockResolvedValueOnce(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }))

    await expect(provider.validateCallback(callbackContext())).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
  })

  it('handles picture as string in response', async () => {
    ;(fetch as any).mockResolvedValueOnce(Response.json(mockTokenData)).mockImplementationOnce((url: string) => {
      if (url.startsWith('https://graph.facebook.com/me')) {
        const mock = { ...mockUser, picture: 'https://example.com/pic.jpg' }
        return Promise.resolve(new Response(JSON.stringify(mock), { headers: { 'Content-Type': 'application/json' } }))
      }
      return Promise.reject(new Error(`Unhandled fetch mock for ${url}`))
    })

    const { user } = await provider.validateCallback(callbackContext())
    expect(user.avatar).toBe('https://example.com/pic.jpg')
  })
})

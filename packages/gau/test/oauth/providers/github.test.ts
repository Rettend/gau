import { describe, expect, it, vi } from 'vite-plus/test'
import { GitHub } from '../../../src/oauth/providers/github'
import { authorizationContext, callbackContext } from '../provider.fixture'

const mockTokenData = { access_token: 'test_access_token', expires_in: 3600, refresh_token: 'test_refresh_token' }
const mockUser = { id: 123, login: 'testuser', name: 'Test User', email: 'public@example.com', avatar_url: 'https://example.com/avatar.png' }
const mockEmails = [
  { email: 'unverified@example.com', primary: false, verified: false, visibility: 'private' },
  { email: 'verified-not-primary@example.com', primary: false, verified: true, visibility: 'public' },
  { email: 'primary-verified@example.com', primary: true, verified: true, visibility: 'public' },
]

vi.stubGlobal('fetch', vi.fn((url: string) => {
  if (url === 'https://github.com/login/oauth/access_token')
    return Promise.resolve(Response.json(mockTokenData))
  if (url.includes('/user/emails')) {
    return Promise.resolve(new Response(JSON.stringify(mockEmails), {
      headers: { 'Content-Type': 'application/json' },
    }))
  }
  if (url.includes('/user')) {
    return Promise.resolve(new Response(JSON.stringify(mockUser), {
      headers: { 'Content-Type': 'application/json' },
    }))
  }
  return Promise.reject(new Error(`Unhandled fetch mock for ${url}`))
}))

describe('gitHub Provider', () => {
  const provider = GitHub({
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    params: { allow_signup: 'true', login: 'base-user' },
  })

  it('should create an authorization URL', async () => {
    const url = await provider.getAuthorizationUrl(authorizationContext())
    expect(url.toString()).toContain('https://github.com/login/oauth/authorize')
    expect(url.searchParams.get('scope')).toBe('read:user user:email')
    expect(url.searchParams.get('allow_signup')).toBe('true')
    expect(url.searchParams.get('login')).toBe('base-user')
  })

  it('merges provider params with per-call params', async () => {
    const url = await provider.getAuthorizationUrl({
      ...authorizationContext(),
      params: { allow_signup: 'false', prompt: 'consent' },
    })

    expect(url.searchParams.get('allow_signup')).toBe('false')
    expect(url.searchParams.get('login')).toBe('base-user')
    expect(url.searchParams.get('prompt')).toBe('consent')
  })

  it('should validate the callback and return user data', async () => {
    const { user, tokens } = await provider.validateCallback(callbackContext())

    expect(tokens).toMatchObject({ accessToken: 'test_access_token', refreshToken: 'test_refresh_token', expiresAt: expect.any(Number) })
    expect(user.id).toBe('123')
    expect(user.name).toBe('Test User')
    expect(user.email).toBe('primary-verified@example.com')
    expect(user.emailVerified).toBe(true)
    expect(user.avatar).toBe('https://example.com/avatar.png')
    expect(user.raw).toEqual(mockUser)
  })

  it('ignores truthy non-boolean verification flags, even on the primary address', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(mockTokenData)).mockResolvedValueOnce(Response.json(mockUser)).mockResolvedValueOnce(Response.json([
      { email: 'primary@example.com', primary: true, verified: 'false' },
      { email: 'alias@example.com', primary: false, verified: 1 },
    ]))
    const { user } = await provider.validateCallback(callbackContext())
    expect(user).toMatchObject({ email: mockUser.email, emailVerified: false })
  })

  it('prefers the real primary address over a truthy non-boolean primary flag', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(mockTokenData)).mockResolvedValueOnce(Response.json(mockUser)).mockResolvedValueOnce(Response.json([
      { email: 'alias@example.com', primary: 'false', verified: true },
      { email: 'primary@example.com', primary: true, verified: true },
    ]))
    const { user } = await provider.validateCallback(callbackContext())
    expect(user).toMatchObject({ email: 'primary@example.com', emailVerified: true })
  })

  it('exchanges the code with the client credentials in the body', async () => {
    vi.mocked(fetch).mockClear()
    await provider.validateCallback(callbackContext())
    const [url, init] = vi.mocked(fetch).mock.calls[0]!
    expect(url).toBe('https://github.com/login/oauth/access_token')
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' })
    expect(new Headers(init!.headers).has('Authorization')).toBe(false)
    expect(Object.fromEntries(init!.body as URLSearchParams)).toEqual({
      grant_type: 'authorization_code',
      code: 'code',
      code_verifier: 'code-verifier',
      redirect_uri: 'https://app.example/api/auth/callback/provider',
      client_id: 'test-client-id',
      client_secret: 'test-client-secret',
    })
  })

  it.each([200, 400])('keeps the token error of a %s response in the server-side cause, without sent credentials', async (status) => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(
      { error: 'bad_verification_code', error_description: 'The code authorization-code is wrong for test-client-secret.' },
      { status },
    ))
    const error = await provider.validateCallback({ ...callbackContext(), code: 'authorization-code' }).catch(e => e)
    expect(error.message).toBe('OAuth2 token exchange failed')
    expect(error.cause.message).toBe(`status ${status}: bad_verification_code: The code [redacted] is wrong for [redacted].`)
  })

  it('refuses an error response instead of reading it as a profile', async () => {
    ;(fetch as any).mockResolvedValueOnce(Response.json(mockTokenData)).mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Bad credentials', id: 1 }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    }))

    await expect(provider.validateCallback(callbackContext())).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
  })

  it.each([
    ['without an id', { login: 'noid' }],
    ['with a string id', { id: '123' }],
    ['with a zero id', { id: 0 }],
  ])('refuses a successful response %s', async (_name, body) => {
    ;(fetch as any).mockResolvedValueOnce(Response.json(mockTokenData)).mockResolvedValueOnce(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }))

    await expect(provider.validateCallback(callbackContext())).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
  })
})

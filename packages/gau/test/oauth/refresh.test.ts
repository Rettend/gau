import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { Google } from '../../src/oauth/providers/google'
import { Microsoft } from '../../src/oauth/providers/microsoft'
import { OAuth2 } from '../../src/oauth/providers/oauth2'
import { OIDC } from '../../src/oauth/providers/oidc'
import { oidcFixture } from './oidc.fixture'

describe('provider refreshAccessToken', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('google refreshAccessToken posts to token endpoint', async () => {
    const provider = Google({ clientId: 'id', clientSecret: 'secret' })
    const now = Math.floor(Date.now() / 1000)
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toContain('oauth2.googleapis.com/token')
      expect(init?.method).toBe('POST')
      return new Response(JSON.stringify({
        access_token: 'new',
        refresh_token: 'rotated',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'read',
      }), { headers: { 'Content-Type': 'application/json' } })
    }))

    const res = await provider.refreshAccessToken!('old')
    expect(res.accessToken).toBe('new')
    expect(res.refreshToken).toBe('rotated')
    expect(res.expiresAt! >= now).toBe(true)
    expect(res.tokenType).toBe('Bearer')
    expect(res.scope).toBe('read')
  })

  it('google refreshAccessToken falls back to previous refresh token', async () => {
    const provider = Google({ clientId: 'id', clientSecret: 'secret' })
    vi.stubGlobal('fetch', vi.fn(async () => {
      return new Response(JSON.stringify({
        access_token: 'new',
        expires_in: '60',
      }), { headers: { 'Content-Type': 'application/json' } })
    }))

    const res = await provider.refreshAccessToken!('old')
    expect(res.accessToken).toBe('new')
    expect(res.refreshToken).toBe('old')
    expect(typeof res.expiresAt).toBe('number')
    expect(res.idToken).toBe(null)
  })

  it('microsoft refreshAccessToken posts to tenant token endpoint', async () => {
    const provider = Microsoft({ clientId: 'id', clientSecret: 'secret' })
    const now = Math.floor(Date.now() / 1000)
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toContain('/oauth2/v2.0/token')
      expect(init?.method).toBe('POST')
      return new Response(JSON.stringify({
        access_token: 'new-ms',
        refresh_token: 'rotated-ms',
        expires_in: 1800,
        token_type: 'Bearer',
        scope: 'email',
        id_token: 'id',
      }), { headers: { 'Content-Type': 'application/json' } })
    }))

    const res = await provider.refreshAccessToken!('old')
    expect(res.accessToken).toBe('new-ms')
    expect(res.refreshToken).toBe('rotated-ms')
    expect(res.expiresAt! >= now).toBe(true)
    expect(res.tokenType).toBe('Bearer')
    expect(res.scope).toBe('email')
    expect(res.idToken).toBe('id')
  })

  it('microsoft refreshAccessToken uses the configured scopes and tenant', async () => {
    const provider = Microsoft({ clientId: 'id', clientSecret: 'secret', tenant: 'consumers', scopes: ['openid', 'profile', 'offline_access', 'User.ReadBasic.All'] })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://login.microsoftonline.com/consumers/oauth2/v2.0/token')
      const body = init?.body as URLSearchParams
      expect(body.get('scope')).toBe('openid profile offline_access User.ReadBasic.All')

      return new Response(JSON.stringify({
        access_token: 'new-ms',
      }), { headers: { 'Content-Type': 'application/json' } })
    }))

    const res = await provider.refreshAccessToken!('old')
    expect(res.accessToken).toBe('new-ms')
    expect(res.refreshToken).toBe('old')
  })

  it('oauth2 refreshes with the configured client authentication', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ access_token: 'new' }))
    const provider = OAuth2({
      clientId: 'id',
      clientSecret: 'secret',
      authorizationEndpoint: 'https://custom.example/login',
      tokenEndpoint: 'https://custom.example/token',
      userinfoEndpoint: 'https://custom.example/me',
      mapProfile: () => ({ id: '1', name: '', email: null, emailVerified: false, avatar: null, raw: {} }),
      fetch,
    })

    await expect(provider.refreshAccessToken!('old')).resolves.toMatchObject({ accessToken: 'new', refreshToken: 'old' })
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe('https://custom.example/token')
    expect(new Headers(init!.headers).get('Authorization')).toBe(`Basic ${btoa('id:secret')}`)
    expect(Object.fromEntries(init!.body as URLSearchParams)).toEqual({ grant_type: 'refresh_token', refresh_token: 'old', client_id: 'id' })
  })

  it('oidc refreshes at the discovered token endpoint', async () => {
    const fixture = await oidcFixture('https://idp.example')
    fixture.setTokens({ access_token: 'new', refresh_token: 'rotated' })
    const provider = OIDC({ issuer: 'https://idp.example', clientId: 'id', fetch: fixture.fetch })

    await expect(provider.refreshAccessToken!('old')).resolves.toMatchObject({ accessToken: 'new', refreshToken: 'rotated' })
    const [url, init] = fixture.fetch.mock.calls.at(-1)!
    expect(url).toBe(fixture.metadata.token_endpoint)
    expect((init!.body as URLSearchParams).get('grant_type')).toBe('refresh_token')
  })

  it('keeps the refusal of a refresh in the server-side cause, without the sent credentials', async () => {
    const provider = Google({ clientId: 'id', clientSecret: 'client-secret' })
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      { error: 'invalid_grant', error_description: 'Token old-refresh-token has expired.' },
      { status: 400 },
    )))

    const error = await provider.refreshAccessToken!('old-refresh-token').catch(error => error)
    expect(error.message).toBe('Token refresh failed')
    expect(error.cause.message).toBe('status 400: invalid_grant: Token [redacted] has expired.')
  })
})

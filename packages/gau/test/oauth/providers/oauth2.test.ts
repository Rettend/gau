import { expect, it, vi } from 'vite-plus/test'
import { s256 } from '../../../src/core/encoding'
import { OAuth2 } from '../../../src/oauth'
import { authorizationContext, callbackContext } from '../provider.fixture'

it('exchanges a code and maps custom bearer-authenticated userinfo', async () => {
  const authorizationEndpoint = 'https://custom.example/login?state=stale&app=keep'
  const tokenEndpoint = 'https://custom.example/token'
  const userinfoEndpoint = 'https://custom.example/me'
  const raw = { externalId: 1234, display: 'Ada', mail: 'ada@example.com', verified: 1 }
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
    if (input === tokenEndpoint) return Response.json({ access_token: 'my-token', token_type: 'Bearer' })
    if (input === userinfoEndpoint) return Response.json(raw)
    throw new Error('Unexpected fetch')
  })
  const mapProfile = vi.fn((profile: Readonly<Record<string, unknown>>) => ({
    id: String(profile.externalId),
    name: String(profile.display),
    email: typeof profile.mail === 'string' ? profile.mail : null,
    emailVerified: profile.verified === 1,
    avatar: null,
    raw: profile,
  }))
  const provider = OAuth2({
    id: 'custom',
    clientId: 'my-id',
    clientSecret: 'my-secret',
    tokenEndpointAuthMethod: 'client_secret_post',
    authorizationEndpoint,
    tokenEndpoint,
    userinfoEndpoint,
    scopes: ['identity'],
    fetch,
    mapProfile,
  })
  const context = authorizationContext()
  const url = await provider.getAuthorizationUrl({
    ...context,
    params: { redirect_uri: 'https://malicious.example', code_challenge_method: 'plain', prompt: 'login' },
  })
  expect(Object.fromEntries(url.searchParams)).toEqual({
    app: 'keep',
    state: context.state,
    client_id: 'my-id',
    redirect_uri: context.callbackUri,
    response_type: 'code',
    scope: 'identity',
    code_challenge: await s256(context.codeVerifier),
    code_challenge_method: 'S256',
    prompt: 'login',
  })
  expect(fetch).not.toHaveBeenCalled()

  const { tokens, user } = await provider.validateCallback(callbackContext())
  expect(tokens).toEqual({ accessToken: 'my-token', tokenType: 'Bearer', refreshToken: null, expiresAt: null, idToken: null, scope: null })
  expect(user).toEqual({
    id: '1234',
    name: 'Ada',
    email: 'ada@example.com',
    emailVerified: true,
    avatar: null,
    raw,
  })
  expect(mapProfile).toHaveBeenCalledExactlyOnceWith(raw)
  expect(fetch).toHaveBeenCalledTimes(2)
  const [tokenUrl, tokenRequest] = fetch.mock.calls[0]!
  expect(tokenUrl).toBe(tokenEndpoint)
  expect(tokenRequest).toMatchObject({ method: 'POST', redirect: 'manual' })
  expect(new Headers(tokenRequest?.headers).has('Authorization')).toBe(false)
  expect(Object.fromEntries(tokenRequest!.body as URLSearchParams)).toEqual({
    grant_type: 'authorization_code',
    code: 'code',
    code_verifier: context.codeVerifier,
    redirect_uri: context.callbackUri,
    client_id: 'my-id',
    client_secret: 'my-secret',
  })
  expect(fetch.mock.calls[1]).toEqual([
    userinfoEndpoint,
    {
      headers: { Accept: 'application/json', Authorization: 'Bearer my-token' },
      redirect: 'manual',
    },
  ])
})

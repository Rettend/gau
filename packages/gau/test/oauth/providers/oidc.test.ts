import { exportJWK, generateKeyPair } from 'jose'
import { beforeEach, describe, expect, it } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters'
import { createAuth, createHandler } from '../../../src'
import { s256 } from '../../../src/core/encoding'
import { OIDC } from '../../../src/oauth'
import { readOAuthCookie } from '../../handler'
import { clientId, oidcFixture } from '../oidc.fixture'
import { callbackContext } from '../provider.fixture'

const issuer = 'https://idp.example/tenant'
const redirectUri = 'https://app.example/api/auth/callback/company'
const callback = { ...callbackContext(redirectUri), nonce: 'nonce' }

async function accountId(iss: string, sub: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([iss, sub])))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

describe('generic OIDC provider', () => {
  let fixture: Awaited<ReturnType<typeof oidcFixture>>
  beforeEach(async () => {
    fixture = await oidcFixture(issuer)
  })
  const provider = () => OIDC({ issuer, clientId, fetch: fixture.fetch })

  describe('userinfo', () => {
    const endpoint = `${issuer}/userinfo`
    const userinfoCalls = () => fixture.fetch.mock.calls.filter(([input]) => String(input) === endpoint)
    function serveUserinfo(respond: () => Response) {
      Object.assign(fixture.metadata, { userinfo_endpoint: endpoint })
      const base = fixture.fetch.getMockImplementation()!
      fixture.fetch.mockImplementation(async (input, init) => String(input) === endpoint ? respond() : base(input, init))
    }
    async function setIdentity(claims: Record<string, unknown>) {
      fixture.setTokens({ id_token: await fixture.signIdentity(claims), access_token: 'api-access' })
    }
    const info = { sub: 'subject', name: 'Info', picture: 'https://example.com/info.png', email: 'info@example.com', email_verified: true }

    it('adds the claims the ID token left out, keeping the ones it has', async () => {
      serveUserinfo(() => Response.json(info))
      await setIdentity({ name: undefined, email: undefined, email_verified: undefined })
      const { user } = await provider().validateCallback(callback)
      expect(user).toMatchObject({
        id: await accountId(issuer, 'subject'),
        name: 'Info',
        email: 'info@example.com',
        emailVerified: true,
        avatar: 'https://example.com/avatar.png',
        raw: { sub: 'subject', name: 'Info', picture: 'https://example.com/avatar.png' },
      })
      expect(new Headers(userinfoCalls()[0]![1]!.headers).get('Authorization')).toBe('Bearer api-access')
    })

    it('does not apply email_verified from userinfo to another address', async () => {
      serveUserinfo(() => Response.json(info))
      await setIdentity({ name: undefined, email_verified: undefined })
      const { user } = await provider().validateCallback(callback)
      expect(user).toMatchObject({ email: 'person@example.com', emailVerified: null })
    })

    it.each([
      ['the ID token has every claim', {}, undefined],
      ['the scopes ask for no claims', { name: undefined, email: undefined }, ['openid']],
    ])('is not requested when %s', async (_name, claims, scopes) => {
      serveUserinfo(() => Response.json(info))
      await setIdentity(claims)
      await OIDC({ issuer, clientId, scopes, fetch: fixture.fetch }).validateCallback(callback)
      expect(userinfoCalls()).toHaveLength(0)
    })

    it.each([
      ['an error status', () => Response.json(info, { status: 500 })],
      ['a body that is not JSON', () => new Response('signed.userinfo.jwt')],
      ['a response without sub', () => Response.json({ name: 'Info' })],
      ['a network error', (): Response => { throw new Error('offline') }],
    ])('leaves the ID token claims in place after %s', async (_name, respond) => {
      serveUserinfo(respond)
      await setIdentity({ name: undefined })
      const { user } = await provider().validateCallback(callback)
      expect(user).toMatchObject({ name: '', email: 'person@example.com', emailVerified: true })
    })

    it('refuses userinfo for another user', async () => {
      serveUserinfo(() => Response.json({ ...info, sub: 'other' }))
      await setIdentity({ name: undefined })
      await expect(provider().validateCallback(callback)).rejects.toThrow('different user')
    })

    it('requires HTTPS for the discovered endpoint', async () => {
      Object.assign(fixture.metadata, { userinfo_endpoint: 'http://idp.example/userinfo' })
      await setIdentity({})
      await expect(provider().validateCallback(callback)).rejects.toThrow('HTTPS')
    })
  })

  it('uses discovery and PKCE, then persists the identity from the verified ID token', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [
        OIDC({
          id: 'company',
          issuer,
          clientId,
          clientSecret: 'oidc-secret',
          fetch: fixture.fetch,
          scopes: ['openid', 'profile'],
          params: { state: 'forged', nonce: 'forged', request_uri: 'https://other.example' },
        }),
      ],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
    })
    const handler = createHandler(auth)
    const start = await handler(new Request('https://app.example/api/auth/company?prompt=login'))
    expect(start.status).toBe(302)
    const url = new URL(start.headers.get('Location')!)
    const state = url.searchParams.get('state')!
    const nonce = url.searchParams.get('nonce')!
    expect(`${url.origin}${url.pathname}`).toBe(fixture.metadata.authorization_endpoint)
    expect(state).toMatch(/^[\w-]{43}$/)
    expect(nonce).toMatch(/^[\w-]{43}$/)
    expect(state).not.toBe(nonce)
    expect(url.searchParams.get('client_id')).toBe(clientId)
    expect(url.searchParams.get('redirect_uri')).toBe(redirectUri)
    expect(url.searchParams.get('scope')).toBe('openid profile')
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('response_mode')).toBe('query')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('prompt')).toBe('login')
    expect(url.searchParams.has('request_uri')).toBe(false)
    expect(url.searchParams.has('client_secret')).toBe(false)

    const idToken = await fixture.signIdentity({ nonce })
    fixture.setTokens({ id_token: idToken, access_token: 'api-access', refresh_token: 'refresh', token_type: 'Bearer' })
    const response = await handler(
      new Request(`${redirectUri}?state=${state}&code=provider-code`, {
        headers: { Cookie: readOAuthCookie(start) },
      }),
    )
    expect(response.status).toBe(302)
    const providerAccountId = await accountId(issuer, 'subject')
    expect(await auth.adapter.getUserByAccount('company', 'subject')).toBeNull()
    const user = await auth.adapter.getUserByAccount('company', providerAccountId)
    expect(user).toMatchObject({
      name: 'Person',
      email: 'person@example.com',
      emailVerified: true,
      image: 'https://example.com/avatar.png',
    })
    expect(await auth.adapter.getAccounts(user!.id)).toMatchObject([
      {
        provider: 'company',
        providerAccountId,
        accessToken: 'api-access',
        idToken,
        refreshToken: 'refresh',
      },
    ])
    expect(fixture.fetch.mock.calls.map(([input]) => String(input))).toEqual([
      `${issuer}/.well-known/openid-configuration`,
      fixture.metadata.token_endpoint,
      fixture.metadata.jwks_uri,
    ])
    const request = fixture.fetch.mock.calls[1]![1]!
    const body = request.body as URLSearchParams
    expect(new Headers(request.headers).get('Authorization')).toBe(`Basic ${btoa(`${clientId}:oidc-secret`)}`)
    expect(body.get('code')).toBe('provider-code')
    expect(body.get('redirect_uri')).toBe(redirectUri)
    expect(await s256(body.get('code_verifier')!)).toBe(url.searchParams.get('code_challenge'))
    expect(request.redirect).toBe('manual')
  })

  it.each([
    ['iss', { iss: 'https://other.example' }, 'ERR_JWT_CLAIM_VALIDATION_FAILED'],
    ['aud', { aud: 'another-client' }, 'ERR_JWT_CLAIM_VALIDATION_FAILED'],
    ['exp', { exp: Math.floor(Date.now() / 1000) - 60 }, 'ERR_JWT_EXPIRED'],
  ])('rejects an invalid %s in an otherwise signed token', async (claim, overrides, code) => {
    fixture.setTokens({ id_token: await fixture.signIdentity(overrides), access_token: 'api-access' })
    await expect(provider().validateCallback(callback)).rejects.toMatchObject({ code, claim })
  })

  it('namespaces the account ID by issuer, so another issuer with the same subject maps to a different account', async () => {
    fixture.setTokens({ id_token: await fixture.signIdentity(), access_token: 'api-access' })
    const first = await provider().validateCallback(callback)
    const otherIssuer = 'https://other-idp.example'
    const other = await oidcFixture(otherIssuer)
    other.setTokens({ id_token: await other.signIdentity(), access_token: 'api-access' })
    const second = await OIDC({ issuer: otherIssuer, clientId, fetch: other.fetch }).validateCallback(callback)
    expect(first.user.raw.sub).toBe('subject')
    expect(second.user.raw.sub).toBe('subject')
    expect(first.user.id).toBe(await accountId(issuer, 'subject'))
    expect(second.user.id).toBe(await accountId(otherIssuer, 'subject'))
    expect(first.user.id).not.toBe(second.user.id)
  })

  it('rejects the wrong nonce', async () => {
    fixture.setTokens({ id_token: await fixture.signIdentity({ nonce: 'wrong' }), access_token: 'api-access' })
    await expect(provider().validateCallback(callback)).rejects.toThrow('Invalid OIDC identity claims')
  })

  it('rejects a disallowed signing algorithm even if discovery advertises it', async () => {
    const key = await generateKeyPair('ES256')
    fixture.metadata.id_token_signing_alg_values_supported.push('ES256')
    fixture.jwksKeys.push({
      ...(await exportJWK(key.publicKey)),
      kid: 'ec-key',
      use: 'sig',
      alg: 'ES256',
    } as typeof fixture.jwk)
    fixture.setTokens({
      id_token: await fixture.signIdentity({}, key.privateKey, 'ES256', 'ec-key'),
      access_token: 'api-access',
    })
    await expect(provider().validateCallback(callback)).rejects.toMatchObject({ code: 'ERR_JOSE_ALG_NOT_ALLOWED' })
    const optIn = OIDC({ issuer, clientId, fetch: fixture.fetch, signingAlgorithms: ['ES256'] })
    await expect(optIn.validateCallback(callback)).resolves.toMatchObject({ user: { id: await accountId(issuer, 'subject') } })
  })

  it('rejects an unknown key id even when a known key signed the token', async () => {
    fixture.setTokens({
      id_token: await fixture.signIdentity({}, undefined, 'RS256', 'unknown'),
      access_token: 'api-access',
    })
    await expect(provider().validateCallback(callback)).rejects.toMatchObject({ code: 'ERR_JWKS_NO_MATCHING_KEY' })
  })
})

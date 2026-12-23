import { exportJWK, generateKeyPair } from 'jose'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vite-plus/test'
import { GauConfigError } from '../../../src/core/errors'
import { Microsoft } from '../../../src/oauth/providers/microsoft'
import { microsoftFixture, microsoftIssuer, personalTenant, workObjectId, workTenant } from '../microsoft.fixture'
import { authorizationContext, callbackContext } from '../provider.fixture'

let mockIdToken: string | null = null

function mockTokenData() {
  const idToken = mockIdToken
  return { access_token: 'test_access_token', expires_in: 3600, refresh_token: 'test_refresh_token', ...(idToken && { id_token: idToken }) }
}

describe('microsoft Provider', () => {
  const options = { clientId: 'test-client-id', clientSecret: 'test-client-secret' }
  let provider: ReturnType<typeof Microsoft>
  let fixture: Awaited<ReturnType<typeof microsoftFixture>>

  beforeEach(async () => {
    fixture = await microsoftFixture()
    provider = Microsoft({ ...options, params: { login_hint: 'default@example.com', prompt: 'consent' } })
    mockIdToken = await fixture.sign()
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/oauth2/v2.0/token')) return Response.json(mockTokenData())
      if (url === 'https://login.microsoftonline.com/contoso.onmicrosoft.com/v2.0/.well-known/openid-configuration')
        return Response.json({ issuer: microsoftIssuer(workTenant) })
      if (/^https:\/\/login\.microsoftonline\.com\/[\w.-]+\/discovery\/v2\.0\/keys$/.test(url))
        return Response.json({ keys: [fixture.jwk] })
      throw new Error(`Unhandled fetch mock for ${url}`)
    }))
  })

  afterEach(() => {
    mockIdToken = null
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('should create an authorization URL', async () => {
    const url = await provider.getAuthorizationUrl(authorizationContext())
    expect(url.toString()).toContain('https://login.microsoftonline.com/common/oauth2/v2.0/authorize')
    expect(url.searchParams.get('login_hint')).toBe('default@example.com')
    expect(url.searchParams.get('prompt')).toBe('consent')
  })

  it('applies the request prompt and params in the authorization URL', async () => {
    const url = await provider.getAuthorizationUrl({
      ...authorizationContext(),
      params: { prompt: 'login', foo: 'bar' },
    })
    expect(url.searchParams.get('prompt')).toBe('login')
    expect(url.searchParams.get('foo')).toBe('bar')
    expect(url.searchParams.get('login_hint')).toBe('default@example.com')
  })

  it('uses the configured tenant, scopes and prompt for a second ID', async () => {
    const xbox = Microsoft({
      id: 'xbox', clientId: 'id', clientSecret: 'secret', tenant: 'consumers', prompt: 'select_account',
      scopes: ['openid', 'profile', 'XboxLive.signin', 'offline_access'], linkOnly: true,
    })
    expectTypeOf(xbox.id).toEqualTypeOf<'xbox'>()
    expectTypeOf(xbox.linkOnly).toEqualTypeOf<true>()
    expect(xbox).toMatchObject({ id: 'xbox', linkOnly: true })
    const url = await xbox.getAuthorizationUrl(authorizationContext())
    expect(url.origin + url.pathname).toBe('https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize')
    expect(url.searchParams.get('prompt')).toBe('select_account')
    expect(url.searchParams.get('scope')).toBe('openid profile XboxLive.signin offline_access')
  })

  it('requests only sign-in scopes by default', async () => {
    const url = await Microsoft(options).getAuthorizationUrl(authorizationContext())
    expect(url.searchParams.get('scope')).toBe('openid profile email')
  })

  it.each([
    [['XboxLive.signin', 'offline_access'], 'openid and profile'],
    [['openid', 'User.Read'], 'profile'],
    [['profile', 'XboxLive.signin'], 'openid'],
  ])('refuses scopes %j when it is created, naming what to add', (scopes, missing) => {
    expect(() => Microsoft({ clientId: 'id', clientSecret: 'secret', scopes }))
      .toThrow(new GauConfigError(`Microsoft scopes must include openid and profile, so gau can read the user from the ID token. Add ${missing} to the scopes.`))
  })

  it('accepts openid and profile in any case', () => {
    expect(() => Microsoft({ clientId: 'id', clientSecret: 'secret', scopes: ['OpenID', 'Profile', 'User.Read'] })).not.toThrow()
  })

  describe('ID token verification', () => {
    const now = Math.floor(Date.now() / 1000)
    it.each([
      ['audience', { aud: 'other-client' }],
      ['multiple audiences', { aud: [options.clientId, 'other-client'] }],
      ['authorized party', { azp: 'other-client' }],
      ['issuer', { iss: `https://example.com/${workTenant}/v2.0` }],
      ['tenant mismatch', { iss: microsoftIssuer(personalTenant) }],
      ['missing tenant', { tid: undefined }],
      ['malformed tenant', { tid: 'common', iss: microsoftIssuer('common') }],
      ['missing expiration', { exp: undefined }],
      ['expired', { iat: now - 3600, exp: now - 120 }],
      ['future not-before', { nbf: now + 120 }],
      ['future issued-at', { iat: now + 120 }],
      ['missing issued-at', { iat: undefined }],
      ['missing subject', { sub: undefined }],
      ['placeholder subject', { sub: ' null ' }],
    ])('refuses invalid %s', async (_name, claims) => {
      mockIdToken = await fixture.sign(claims)
      await expect(provider.validateCallback(callbackContext())).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
    })

    it.each([
      ['not-before and issued-at', { iat: now + 30, nbf: now + 30 }],
      ['expiration', { iat: now - 3600, exp: now - 30 }],
    ])('allows a clock difference of under a minute in %s', async (_name, claims) => {
      mockIdToken = await fixture.sign(claims)
      await expect(provider.validateCallback(callbackContext())).resolves.toMatchObject({ user: { id: workObjectId } })
    })

    it('refuses a signature from an untrusted key with the same kid', async () => {
      const other = await generateKeyPair('RS256')
      mockIdToken = await fixture.sign({}, other.privateKey)
      await expect(provider.validateCallback(callbackContext())).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
    })

    it('refuses algorithms other than RS256 even when the key is published', async () => {
      const other = await generateKeyPair('ES256')
      fixture.jwk = { ...await exportJWK(other.publicKey), kid: fixture.jwk.kid, use: 'sig', issuer: microsoftIssuer(workTenant) }
      mockIdToken = await fixture.sign({}, other.privateKey, 'ES256')
      await expect(provider.validateCallback(callbackContext())).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
    })

    it('does not trust a signing key scoped to another tenant', async () => {
      fixture.jwk.issuer = microsoftIssuer(personalTenant)
      mockIdToken = await fixture.sign()
      await expect(provider.validateCallback(callbackContext())).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
    })

    it.each([
      ['consumers', workTenant],
      ['organizations', personalTenant],
      [workTenant, personalTenant],
      ['contoso.onmicrosoft.com', personalTenant],
    ])('refuses a valid token from another tenant for %s', async (tenant, tid) => {
      mockIdToken = await fixture.sign({ tid, iss: microsoftIssuer(tid) })
      await expect(Microsoft({ ...options, tenant }).validateCallback(callbackContext())).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
    })

    it.each(['organizations', workTenant, 'contoso.onmicrosoft.com'])('accepts a work token for %s', async (tenant) => {
      fixture.jwk.issuer = microsoftIssuer(workTenant)
      mockIdToken = await fixture.sign()
      await expect(Microsoft({ ...options, tenant }).validateCallback(callbackContext())).resolves.toMatchObject({ user: { id: workObjectId } })
      expect(fetch).toHaveBeenCalledWith(`https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`, expect.anything())
    })
  })

  describe('account ID and profile', () => {
    const xbox = Microsoft({ id: 'xbox', clientId: 'xbox-client', clientSecret: 'secret', tenant: 'consumers', scopes: ['openid', 'profile', 'XboxLive.signin', 'offline_access'] })
    const claims = { aud: 'xbox-client', oid: '00000000-0000-0000-4a3b-0c2d1e5f6789', tid: personalTenant, iss: microsoftIssuer(personalTenant) }

    it('reads the user from the signed ID token alone', async () => {
      const profile = { ...claims, name: 'Gamer', email: 'gamer@example.com', preferred_username: 'gamer@outlook.com' }
      mockIdToken = await fixture.sign(profile)
      const { user, tokens } = await xbox.validateCallback(callbackContext())
      expect(user).toMatchObject({ id: '4a3b0c2d1e5f6789', name: 'Gamer', email: 'gamer@example.com', emailVerified: true, avatar: null, raw: profile })
      expect(tokens).toMatchObject({ accessToken: 'test_access_token', refreshToken: 'test_refresh_token' })
      expect(vi.mocked(fetch).mock.calls.map(([input]) => String(input))).toEqual([
        'https://login.microsoftonline.com/consumers/oauth2/v2.0/token',
        'https://login.microsoftonline.com/consumers/discovery/v2.0/keys',
      ])
    })

    it.each([
      ['00000000-0000-0000-000B-0C2D1E5F6789', '000b0c2d1e5f6789'],
      [workObjectId, workObjectId],
    ])('stores a personal account with oid %s as %s', async (oid, id) => {
      mockIdToken = await fixture.sign({ ...claims, oid })
      await expect(xbox.validateCallback(callbackContext())).resolves.toMatchObject({ user: { id } })
    })

    it('keeps the whole oid of a work account', async () => {
      const oid = '00000000-0000-0000-4a3b-0c2d1e5f6789'
      mockIdToken = await fixture.sign({ oid })
      await expect(provider.validateCallback(callbackContext())).resolves.toMatchObject({ user: { id: oid } })
    })

    it('falls back to an unverified preferred_username', async () => {
      mockIdToken = await fixture.sign({ ...claims, preferred_username: 'gamer@outlook.com' })
      const { user } = await xbox.validateCallback(callbackContext())
      expect(user).toMatchObject({ name: '', email: 'gamer@outlook.com', emailVerified: false })
    })

    it.each([
      ['no', undefined],
      ['a blank', ' '],
      ['a numeric', 7],
    ])('fails sign-in with %s oid instead of using the per-app sub', async (_name, oid) => {
      mockIdToken = await fixture.sign({ ...claims, oid })
      await expect(xbox.validateCallback(callbackContext())).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
    })

    it('never verifies a guest email', async () => {
      mockIdToken = await fixture.sign({ ...claims, xms_edov: true, acct: 1, email: 'guest@example.com' })
      const { user } = await xbox.validateCallback(callbackContext())
      expect(user).toMatchObject({ email: 'guest@example.com', emailVerified: false })
    })

    it.each([
      ['a malformed', async () => 'not-a-jwt'],
      ['an unsigned', async () => `${(await fixture.sign(claims)).split('.').slice(0, 2).join('.')}.`],
      ['no', async () => null],
    ])('refuses %s ID token', async (_name, idToken) => {
      mockIdToken = await idToken()
      await expect(xbox.validateCallback(callbackContext())).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
    })
  })

  describe('validateCallback', () => {
    it.each([
      ['personal account', { tid: personalTenant, iss: microsoftIssuer(personalTenant) }],
      ['member', { xms_edov: true, acct: 0 }],
      ['member with a string claim', { xms_edov: true, acct: '0' }],
    ])('verifies the ID token email for a %s', async (_name, claims) => {
      mockIdToken = await fixture.sign({ ...claims, email: 'member@example.com' })
      const { user } = await provider.validateCallback(callbackContext())
      expect(user).toMatchObject({ email: 'member@example.com', emailVerified: true })
    })

    it.each([
      ['only verified_primary_email is present', { verified_primary_email: 'work@example.com' }],
      ['xms_edov is not true', { xms_edov: false, acct: 0 }],
      ['xms_edov is a string', { xms_edov: '1', acct: 0 }],
      ['membership is unknown', { xms_edov: true }],
      ['membership is malformed', { xms_edov: true, acct: false }],
      ['a guest has a verified domain', { xms_edov: true, acct: 1 }],
      ['guest status is a string', { xms_edov: true, acct: '1' }],
      ['a personal account is a guest', { tid: personalTenant, iss: microsoftIssuer(personalTenant), acct: 1 }],
      ['a personal account has no email', { tid: personalTenant, iss: microsoftIssuer(personalTenant), email: undefined }],
      ['a member has no email', { xms_edov: true, acct: 0, email: undefined }],
    ])('leaves the email unverified when %s', async (_name, claims) => {
      mockIdToken = await fixture.sign({ email: 'work@example.com', ...claims })
      const { user } = await provider.validateCallback(callbackContext())
      expect(user).toMatchObject({ email: 'email' in claims ? null : 'work@example.com', emailVerified: false })
    })

    it('can opt out of email auto-linking', () => {
      expect(Microsoft(options).allowEmailAutoLink).toBeUndefined()
      expect(Microsoft({ ...options, allowEmailAutoLink: false }).allowEmailAutoLink).toBe(false)
    })
  })
})

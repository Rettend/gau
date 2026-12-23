import { authInternals } from '../../src/core/authInternals'
import { Buffer } from 'node:buffer'
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from 'jose'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters/memory/index'
import { createAuth } from '../../src/core/createAuth'
import { createHandler, ErrorCodes, GauConfigError } from '../../src'
import { GitHub, Google, Microsoft } from '../../src/oauth'
import { sessionClaims } from '../handler'

describe('createAuth', () => {
  const adapter = MemoryAdapter()
  const secret = 'test-auth-secret-at-least-32-bytes'
  let es256Secret: string

  beforeEach(async () => {
    vi.useFakeTimers()
    const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const exportedPkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)
    es256Secret = Buffer.from(exportedPkcs8).toString('base64url')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // Without a bundler, esm-env reports development for every NODE_ENV except production.
  it.each([
    ['development', true],
    [undefined, true],
    ['staging', false],
    ['test', false],
    ['production', false],
  ])('defaults development from the build when NODE_ENV is %s', (nodeEnv, expected) => {
    vi.stubEnv('NODE_ENV', nodeEnv)
    try {
      expect(createAuth({ adapter, providers: [] }).development).toBe(expected)
    }
    finally {
      vi.unstubAllEnvs()
    }
  })

  it('initializes with default options', () => {
    const auth = createAuth({ adapter, providers: [] })
    expect(auth.basePath).toBe('/api/auth')
    expect(auth.session.ttl).toBe(3600 * 24 * 7)
    expect(auth.cookieOptions.path).toBe('/')
    expect(auth.trustedOrigins).toEqual([])
    expect(auth.linking.byVerifiedEmail).toBe(true)
  })

  it('initializes with custom options', () => {
    const auth = createAuth({
      adapter,
      providers: [],
      basePath: '/custom/auth',
      session: { ttl: 60 },
      cookies: { path: '/custom' },
      trustedOrigins: ['https://example.com/', 'tauri://localhost'],
      linking: { byVerifiedEmail: false },
    })
    expect(auth.basePath).toBe('/custom/auth')
    expect(auth.session.ttl).toBe(60)
    expect(auth.cookieOptions.path).toBe('/custom')
    expect(auth.trustedOrigins).toEqual(['https://example.com', 'tauri://localhost'])
    expect(auth.linking.byVerifiedEmail).toBe(false)
  })

  it.each([
    ['a bare host', 'app.example.com'],
    ['a host and port', 'app.example.com:8443'],
    ['a URL with a path', 'https://app.example.com/app'],
    ['a URL with a query', 'https://app.example.com?x=1'],
    ['a wildcard', '*'],
    ['an opaque origin', 'null'],
  ])('rejects %s in trustedOrigins', (_, origin) => {
    expect(() => createAuth({ adapter, providers: [], trustedOrigins: [origin] }))
      .toThrow('trustedOrigins must contain full origins, such as https://app.example.com.')
  })

  it('rejects plain HTTP trusted origins outside development, except tauri.localhost', () => {
    for (const origin of ['http://app.example.com', 'http://localhost:3000'])
      expect(() => createAuth({ adapter, providers: [], trustedOrigins: [origin] })).toThrow(GauConfigError)
    expect(createAuth({ adapter, providers: [], trustedOrigins: ['http://tauri.localhost'] }).trustedOrigins)
      .toEqual(['http://tauri.localhost'])
    expect(createAuth({ adapter, providers: [], development: true, trustedOrigins: ['http://192.168.0.7:1420'] }).trustedOrigins)
      .toEqual(['http://192.168.0.7:1420'])
  })

  it('fails at startup when the adapter lacks a method that sign-in needs', () => {
    const { commitSignIn: _commit, verification: _verification, ...incomplete } = adapter
    const options = { adapter: incomplete, jwt: { secret } }
    // @ts-expect-error Adapters must implement every method.
    expect(() => createAuth({ ...options, providers: [GitHub({ clientId: 'id', clientSecret: 'secret' })] }))
      .toThrow('The adapter must implement verification, commitSignIn.')
    // @ts-expect-error Adapters must implement every method.
    expect(() => createAuth({ ...options, providers: [] })).not.toThrow()
  })

  it('exposes raw persistence only on the adapter and keeps signing internals private', () => {
    const auth = createAuth({ adapter, providers: [], jwt: { secret } })
    expect(auth.adapter).toBe(adapter)
    const hidden = [
      'verification',
      'incrementSessionVersion',
      'getUser',
      'getUserByEmail',
      'getUserByAccount',
      'getAccounts',
      'getUserAndAccounts',
      'createUser',
      'createUserWithAccount',
      'updateUser',
      'deleteUser',
      'commitSignIn',
      'rotateAccount',
      'pluginKit',
      'hashVerification',
      'oauthTransactions',
    ] as const
    expectTypeOf<Extract<keyof typeof auth, typeof hidden[number]>>().toBeNever()
    for (const key of hidden) expect(key in auth).toBe(false)
    expect(auth.unlinkAccount).not.toBe(adapter.unlinkAccount)
    expect(auth.revokeSessions).not.toBe(adapter.incrementSessionVersion)
  })

  it('uses providers and plugins that are class instances', async () => {
    class Provider {
      readonly id = 'custom'
      readonly kind = 'oauth2'
      #url = new URL('https://provider.test/authorize')

      async getAuthorizationUrl() {
        return this.#url
      }

      async validateCallback(): Promise<never> {
        throw new Error('not used')
      }
    }
    class Plugin {
      readonly id = 'check'
      #allowed = false
      session = { verify: () => this.#allowed }
    }

    const auth = createAuth({ adapter, providers: [new Provider()], jwt: { secret }, plugins: [new Plugin()] })
    const response = await createHandler(auth)(new Request('https://app.test/api/auth/custom'))
    expect(response.headers.get('Location')).toBe('https://provider.test/authorize')
    const user = await auth.adapter.createUser({})
    expect(await auth.validateSession((await auth.issueSession(user.id)).token)).toBeNull()
  })

  it('keeps working when copied with other settings', async () => {
    const auth = createAuth({ adapter, providers: [], jwt: { secret } })
    const response = await createHandler({ ...auth, errorRedirect: '/error' })(
      new Request('https://app.test/api/auth/unknown'),
    )
    expect(response.headers.get('Location')).toMatch(/^\/error\?/)
    expect(authInternals({ ...auth })).toBe(authInternals(auth))
    expect(() => authInternals({})).toThrow(GauConfigError)
  })

  it('creates and validates a session', async () => {
    const auth = createAuth({ adapter, providers: [], jwt: { secret, algorithm: 'HS256' } })
    const user = await auth.adapter.createUser({ name: 'Bob', email: 'bob@example.com' })
    const sessionToken = (await auth.issueSession(user.id)).token

    const validated = await auth.validateSession(sessionToken)
    expect(validated).not.toBeNull()
    expect(validated?.user?.id).toBe(user.id)
    expect(validated?.session?.sub).toBe(user.id)
  })

  it('returns null when validating an expired session', async () => {
    const auth = createAuth({ adapter, providers: [], jwt: { secret, algorithm: 'HS256' }, session: { ttl: 60 } })
    const user = await auth.adapter.createUser({ name: 'Charlie', email: 'charlie@example.com' })
    const sessionToken = (await auth.issueSession(user.id)).token

    vi.advanceTimersByTime(61 * 1000) // 61 seconds later

    const validated = await auth.validateSession(sessionToken)
    expect(validated).toBeNull()
  })

  it('returns null when validating a session for a non-existent user', async () => {
    const auth = createAuth({ adapter, providers: [], jwt: { secret, algorithm: 'HS256' } })
    const sessionToken = (await authInternals(auth).kit.mintSession({ id: 'non-existent-user-id', sessionVersion: 0 })).token
    const validated = await auth.validateSession(sessionToken)
    expect(validated).toBeNull()
  })

  it('returns null when validating a session for a deleted user', async () => {
    const auth = createAuth({ adapter, providers: [], jwt: { secret, algorithm: 'HS256' } })
    const user = await auth.adapter.createUser({ name: 'Ephemeral User' })
    const sessionToken = (await auth.issueSession(user.id)).token

    await adapter.deleteUser(user.id)

    const validated = await auth.validateSession(sessionToken)
    expect(validated).toBeNull()
  })

  it('returns null when validating an invalid token', async () => {
    const auth = createAuth({ adapter, providers: [], jwt: { secret } })
    const validated = await auth.validateSession('invalid-token')
    expect(validated).toBeNull()
  })

  it('reports a missing secret instead of an invalid session', async () => {
    const auth = createAuth({ adapter, providers: [] })
    await expect(auth.validateSession('invalid-token')).rejects.toMatchObject({
      code: ErrorCodes.SESSION_VALIDATION_FAILED,
      cause: expect.any(GauConfigError),
    })
  })

  it('defaults to HS256 and requires at least 32 UTF-8 bytes per secret', async () => {
    for (const invalid of ['', 'a'.repeat(31), 'é'.repeat(15), [secret, 'short']])
      expect(() => createAuth({ adapter, providers: [], jwt: { secret: invalid } })).toThrow('at least 32 bytes')
    const key = 'é'.repeat(16)
    const auth = createAuth({ adapter, providers: [], jwt: { secret: key } })
    const user = await auth.adapter.createUser({})
    const token = (await auth.issueSession(user.id)).token
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: 'HS256', kid: expect.any(String) })
    expect((await jwtVerify(token, new TextEncoder().encode(key))).payload.sub).toBe(user.id)
    expect((await createHandler(auth)(new Request('https://example.com/api/auth/jwks'))).status).toBe(404)
  })

  it.each(['HS256', 'ES256'] as const)('rotates %s keys and keeps previously signed sessions valid', async (algorithm) => {
    const previous = algorithm === 'HS256' ? `${secret}-old` : es256Secret
    const current = algorithm === 'HS256' ? secret : Buffer.from(await crypto.subtle.exportKey(
      'pkcs8',
      (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])).privateKey,
    )).toString('base64url')
    const open = (secret: string | string[]) => createAuth({ adapter, providers: [], basePath: '/auth', jwt: { algorithm, secret } })
    const old = open(previous)
    const user = await old.adapter.createUser({})
    const oldToken = (await old.issueSession(user.id)).token
    const rotated = open([current, previous])
    const newToken = (await rotated.issueSession(user.id)).token
    const oldKid = decodeProtectedHeader(oldToken).kid
    const newKid = decodeProtectedHeader(newToken).kid
    expect(newKid).not.toBe(oldKid)
    expect(decodeProtectedHeader((await open(current).issueSession(user.id)).token).kid).toBe(newKid)
    expect((await rotated.validateSession(oldToken))?.user?.id).toBe(user.id)
    expect(await old.validateSession(newToken)).toBeNull()
    expect(await open(current).validateSession(oldToken)).toBeNull()

    if (algorithm === 'ES256') {
      const response = await createHandler(rotated)(new Request('https://example.com/auth/jwks'))
      expect(response.status).toBe(200)
      const jwks = await response.json()
      expect(jwks.keys.map(({ kid }: { kid: string }) => kid)).toEqual([newKid, oldKid])
      for (const key of jwks.keys) {
        expect(key).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' })
        expect(key).not.toHaveProperty('d')
      }
      const keys = createLocalJWKSet(jwks)
      for (const token of [oldToken, newToken])
        expect((await jwtVerify(token, keys, { algorithms: ['ES256'] })).payload.sub).toBe(user.id)
      await expect(jwtVerify(await rotated.signJWT({ sub: user.id }), keys)).rejects.toThrow()
    }
  })

  it('derives stable, distinct email and application signing keys across restarts', async () => {
    const open = (secret: string) => createAuth({ adapter, providers: [], jwt: { secret } })
    const first = open(secret)
    const restarted = open(secret)
    const hash = await authInternals(first).hashVerification('same input')
    expect(hash).toBe(await authInternals(restarted).hashVerification('same input'))
    expect(hash).not.toBe(await authInternals(open(`${secret}-other`)).hashVerification('same input'))
    const rawKey = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
    )
    expect(hash).not.toBe(Buffer.from(await crypto.subtle.sign('HMAC', rawKey, new TextEncoder().encode('gau:email:same input'))).toString('hex'))
    const user = await first.adapter.createUser({})
    const token = await first.signJWT({ sub: user.id }, { ttl: 60 })
    expect(await restarted.verifyJWT(token)).toMatchObject({ sub: user.id, typ: 'gau:custom' })
    await expect(jwtVerify(token, rawKey)).rejects.toThrow()
    expect(await restarted.validateSession(token)).toBeNull()
  })

  it('does not derive purpose keys from an invalid ES256 private key', async () => {
    const auth = createAuth({ adapter, providers: [], jwt: { algorithm: 'ES256', secret: 'aa' } })
    await expect(authInternals(auth).hashVerification('value')).rejects.toThrow('Invalid secret')
    await expect(auth.signJWT({ custom: 'value' })).rejects.toThrow('Invalid secret')
  })

  it('rejects two providers with the same ID', () => {
    const options = { clientId: 'id', clientSecret: 'secret' }
    expect(() => createAuth({
      adapter,
      providers: [Microsoft(options), Microsoft({ ...options, tenant: 'consumers' })],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
    })).toThrow('Provider IDs must be unique.')
    expect(() => createAuth({
      adapter,
      providers: [GitHub(options), Google({ ...options, id: 'github' })],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
    })).toThrow('Provider IDs must be unique.')
  })

  it.each(['', '.', '..', 'a/b', 'a\\b', 'a%2fb', 'a?b', 'a#b', 'a b', 'a\n', 'work:github'])('rejects unsafe provider IDs: %j', (id) => {
    expect(() => createAuth({
      adapter: MemoryAdapter(), providers: [GitHub({ id, clientId: 'id', clientSecret: 'secret' })],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
    })).toThrow('safe URL path')
  })

  it('rejects a provider ID that is a reserved route segment', () => {
    expect(() => createAuth({
      adapter,
      providers: [Microsoft({ id: 'callback', clientId: 'id', clientSecret: 'secret' })],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
    })).toThrow('reserved route segment')
  })

  it('types a provider configured twice under its own ID', () => {
    const options = { clientId: 'id', clientSecret: 'secret' }
    const auth = createAuth({
      adapter,
      providers: [
        Microsoft(options),
        Microsoft({ ...options, id: 'xbox', tenant: 'consumers', scopes: ['openid', 'profile', 'XboxLive.signin', 'offline_access'], linkOnly: true }),
      ],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
    })
    expect([...auth.providerMap.keys()]).toEqual(['microsoft', 'xbox'])
    expectTypeOf<Parameters<typeof auth.getAccessToken>[1]>().toEqualTypeOf<'microsoft' | 'xbox'>()
    // @ts-expect-error Only configured provider IDs are accepted.
    void auth.getAccessToken('user', 'github')
  })
})

describe('createAuth validation and session lifetime', () => {
  const secret = 'test-auth-secret-at-least-32-bytes'
  const provider = (id: string, kind: 'oauth2' | 'oidc' | 'openid2' = 'oauth2') =>
    ({ id, kind, getAuthorizationUrl: vi.fn(), validateCallback: vi.fn() }) as any

  it.each(['oauth2', 'oidc', 'openid2'] as const)('requires jwt.secret for %s providers', (kind) => {
    expect(() => createAuth({ adapter: MemoryAdapter(), providers: [provider('custom', kind)] }))
      .toThrow(new GauConfigError('Set jwt.secret in createAuth().'))
  })

  it.each(['session', 'callback', 'jwks'])('rejects a provider named %s', (id) => {
    expect(() => createAuth({ adapter: MemoryAdapter(), providers: [provider(id)], jwt: { secret } }))
      .toThrow(new GauConfigError(`Provider "${id}" uses a reserved route segment.`))
  })

  it.each([1.5, -1, '3600', Number.NaN, Infinity, null])('rejects session.ttl %s', (ttl) => {
    expect(() => createAuth({ adapter: MemoryAdapter(), providers: [], jwt: { secret }, session: { ttl: ttl as any } }))
      .toThrow(new GauConfigError('session.ttl must be a whole number of seconds, or 0 for no expiry.'))
  })

  it.each([1.5, -1, '3600'])('rejects a per-call ttl of %s', async (ttl) => {
    const auth = createAuth({ adapter: MemoryAdapter(), providers: [], jwt: { secret } })
    const user = await auth.adapter.createUser({})
    const { token } = await auth.issueSession(user.id)
    const error = new TypeError('ttl must be a whole number of seconds, or 0 for no expiry.')
    for (const call of [
      () => auth.issueSession(user.id, { ttl: ttl as any }),
      () => auth.issueSession(user.id, { data: {}, ttl: ttl as any }).then(session => session.token),
      () => auth.refreshSession(token, { ttl: ttl as any }),
      () => authInternals(auth).kit.mintSession(user, { ttl: ttl as any }),
    ]) {
      await expect(call()).rejects.toThrow(TypeError)
      await expect(call()).rejects.toThrow(error)
    }
  })

  it('resolves session.refresh, defaulting to halfway through the lifetime', () => {
    const create = (refresh?: any) => createAuth({ adapter: MemoryAdapter(), providers: [], jwt: { secret }, session: { refresh } })
    expect(create().session.refresh).toEqual({ threshold: 0.5 })
    expect(create(false).session.refresh).toBe(false)
    expect(create({ threshold: 0, ttl: 60 }).session.refresh).toEqual({ threshold: 0, ttl: 60 })
    expect(() => create(true)).toThrow(new GauConfigError('session.refresh must be false or an object.'))
    for (const threshold of [1, -0.1, Number.NaN, '0.5'])
      expect(() => create({ threshold })).toThrow(new GauConfigError('session.refresh.threshold must be a number from 0 up to, but not including, 1.'))
    expect(() => create({ ttl: 1.5 })).toThrow(new GauConfigError('session.refresh.ttl must be a whole number of seconds, or 0 for no expiry.'))
  })

  it('gives sessions without expiry a 400-day cookie when issuing and refreshing', async () => {
    const auth = createAuth({ adapter: MemoryAdapter(), providers: [], jwt: { secret }, session: { ttl: 0 } })
    const user = await auth.adapter.createUser({})
    const issued = await auth.issueSession(user.id)
    expect(issued.maxAge).toBe(34560000)
    expect(issued.cookie).toContain('Max-Age=34560000;')
    expect(await sessionClaims(issued.token, secret)).not.toHaveProperty('exp')
    const refreshed = await auth.refreshSession(issued.token)
    expect(refreshed?.maxAge).toBe(34560000)
    expect(refreshed?.cookie).toContain('Max-Age=34560000;')
    expect(await sessionClaims(refreshed!.token, secret)).not.toHaveProperty('exp')
  })

  it('does not accept session tokens in verifyJWT', async () => {
    const auth = createAuth({ adapter: MemoryAdapter(), providers: [], jwt: { secret } })
    const user = await auth.adapter.createUser({})
    const { token } = await auth.issueSession(user.id)
    expect(await auth.validateSession(token)).not.toBeNull()
    expect(await auth.verifyJWT(token)).toBeNull()
  })
})

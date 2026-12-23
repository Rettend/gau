import { Buffer } from 'node:buffer'
import { importPKCS8, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters/memory'
import { createAuth, GauConfigError } from '../../src'

const secret = 'test-auth-secret-at-least-32-bytes'

async function es256Secret() {
  const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])
  return Buffer.from(await crypto.subtle.exportKey('pkcs8', privateKey)).toString('base64url')
}

function open(jwt: NonNullable<Parameters<typeof createAuth>[0]['jwt']>) {
  return createAuth({ adapter: MemoryAdapter(), providers: [], jwt })
}

describe('signJWT and verifyJWT', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each(['HS256', 'ES256'] as const)('accepts a token until it expires with %s', async (algorithm) => {
    const auth = open({ algorithm, secret: algorithm === 'ES256' ? await es256Secret() : secret })
    const token = await auth.signJWT({ foo: 'bar' }, { sub: 'user-1', ttl: 60 })
    vi.advanceTimersByTime(59_000)
    expect(await auth.verifyJWT(token)).toMatchObject({ foo: 'bar', sub: 'user-1' })
    vi.advanceTimersByTime(2_000)
    expect(await auth.verifyJWT(token)).toBeNull()
  })

  it.each(['HS256', 'ES256'] as const)('keeps verifying after %s secret rotation', async (algorithm) => {
    const [previous, current] =
      algorithm === 'ES256' ? [await es256Secret(), await es256Secret()] : [secret, `new-${secret}`]
    const token = await open({ algorithm, secret: previous }).signJWT({ foo: 'bar' })
    expect(await open({ algorithm, secret: [current!, previous!] }).verifyJWT(token)).toMatchObject({ foo: 'bar' })
    expect(await open({ algorithm, secret: current }).verifyJWT(token)).toBeNull()
  })

  it('checks the issuer and audience of the call, or else of the configuration', async () => {
    const auth = open({ secret, iss: 'my-app', aud: 'web' })
    const token = await auth.signJWT({})
    expect(await auth.verifyJWT(token)).toMatchObject({ iss: 'my-app', aud: 'web' })
    expect(await auth.verifyJWT(token, { iss: undefined, aud: undefined })).not.toBeNull()
    expect(await auth.verifyJWT(token, { iss: 'other' })).toBeNull()
    expect(await auth.verifyJWT(token, { aud: 'other' })).toBeNull()

    const custom = await auth.signJWT({}, { iss: 'invites', aud: ['one', 'two'] })
    expect(await auth.verifyJWT(custom, { iss: 'invites', aud: ['two', 'three'] })).toMatchObject({
      aud: ['one', 'two'],
    })
    for (const options of [undefined, { iss: undefined, aud: 'one' }, { iss: 'invites', aud: undefined }])
      expect(await auth.verifyJWT(custom, options)).toBeNull()
    expect(await auth.verifyJWT(await open({ secret }).signJWT({}))).toBeNull()
  })

  it('rejects a token before its nbf time', async () => {
    const auth = open({ secret })
    const token = await auth.signJWT({ nbf: Math.floor(Date.now() / 1000) + 60 })
    expect(await auth.verifyJWT(token)).toBeNull()
    vi.advanceTimersByTime(60_000)
    expect(await auth.verifyJWT(token)).not.toBeNull()
  })

  it('reports an unusable secret instead of an invalid token', async () => {
    const token = await open({ secret }).signJWT({})
    for (const jwt of [{}, { secret: [] }, { algorithm: 'ES256', secret: 'not-a-valid-key' }] as const) {
      await expect(open(jwt).signJWT({})).rejects.toThrow(GauConfigError)
      await expect(open(jwt).verifyJWT(token)).rejects.toThrow(GauConfigError)
    }
    expect(() => open({ algorithm: 'ES256', secret: 'not-base64-url-$$' })).toThrow('Invalid secret')
  })
})

describe('session tokens', () => {
  it('only accepts the configured algorithm and a known key ID', async () => {
    const key = await es256Secret()
    const auth = open({ algorithm: 'ES256', secret: key })
    const user = await auth.adapter.createUser({})
    const { token } = await auth.issueSession(user.id)
    const [header, body] = token.split('.').map((part) => Buffer.from(part, 'base64url').toString())
    const claims = JSON.parse(body!)
    const { kid } = JSON.parse(header!)
    const privateKey = await importPKCS8(
      `-----BEGIN PRIVATE KEY-----\n${Buffer.from(key, 'base64url').toString('base64')}\n-----END PRIVATE KEY-----`,
      'ES256',
    )
    const jwks = await auth.getJWKS!()
    const publicBytes = new TextEncoder().encode(JSON.stringify(jwks.keys[0]))

    expect(
      await auth.validateSession(await new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid }).sign(privateKey)),
    ).not.toBeNull()
    expect(
      await auth.validateSession(await new SignJWT(claims).setProtectedHeader({ alg: 'ES256' }).sign(privateKey)),
    ).toBeNull()
    expect(
      await auth.validateSession(
        await new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'other' }).sign(privateKey),
      ),
    ).toBeNull()
    expect(
      await auth.validateSession(await new SignJWT(claims).setProtectedHeader({ alg: 'HS256', kid }).sign(publicBytes)),
    ).toBeNull()
    const unsigned = Buffer.from(JSON.stringify({ alg: 'none', kid })).toString('base64url')
    expect(await auth.validateSession(`${unsigned}.${token.split('.')[1]}.`)).toBeNull()
  })
})

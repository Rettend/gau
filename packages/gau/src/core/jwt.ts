import type { JWK, JSONWebKeySet, JWTHeaderParameters } from 'jose'
import { base64url, calculateJwkThumbprint, exportJWK, importJWK, jwtVerify, SignJWT } from 'jose'
import { GauConfigError } from './errors'

interface Claims {
  iss?: string
  aud?: string | string[]
}

interface SignOptions extends Claims {
  sub?: string
  /** Lifetime in seconds. Without it, the token only expires if the payload has an `exp`. */
  ttl?: number
}

interface Key {
  kid: string
  privateKey: CryptoKey
  publicKey: CryptoKey
  jwk?: JWK
}

const encoder = new TextEncoder()

async function deriveHmacKey(root: Uint8Array<ArrayBuffer>, purpose: string, usages: KeyUsage[]) {
  const key = await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: encoder.encode(purpose) },
    key,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    usages,
  )
}

function lazy<T>(load: () => Promise<T>) {
  let value: Promise<T> | undefined
  return () => (value ??= load())
}

async function importKeyPair(root: Uint8Array<ArrayBuffer>): Promise<Key> {
  try {
    const privateKey = await crypto.subtle.importKey('pkcs8', root, { name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
    ])
    const { crv, x, y } = await exportJWK(privateKey)
    const jwk = { kty: 'EC', crv, x, y, alg: 'ES256', use: 'sig' }
    const kid = await calculateJwkThumbprint(jwk)
    const publicKey = (await importJWK(jwk, 'ES256')) as CryptoKey
    return { kid, privateKey, publicKey, jwk: { ...jwk, kid } }
  } catch (cause) {
    throw new GauConfigError(
      'Invalid secret. Must be a base64url-encoded PKCS#8 private key for ES256. Use `bunx gau secret --es256` to generate one.',
      cause,
    )
  }
}

function keyRing(algorithm: 'ES256' | 'HS256', keys: (() => Promise<Key>)[]) {
  const loadAll = lazy(async () => {
    if (!keys.length) throw new GauConfigError('Set jwt.secret in createAuth().')
    return new Map((await Promise.all(keys.map((load) => load()))).map((key) => [key.kid, key]))
  })
  async function check<T>(
    token: string,
    { iss, aud }: Claims,
    select: (header: JWTHeaderParameters) => CryptoKey | undefined,
  ): Promise<T | null> {
    try {
      const { payload } = await jwtVerify(
        token,
        (header) => {
          const key = select(header)
          if (!key) throw new Error('Unknown signing key')
          return key
        },
        { algorithms: [algorithm], issuer: iss, audience: aud },
      )
      return payload as T
    } catch {
      return null
    }
  }
  return {
    /** Signs with the first key. */
    async sign(payload: Record<string, unknown>, { iss, aud, sub, ttl }: SignOptions = {}): Promise<string> {
      const [key] = (await loadAll()).values()
      const iat = Math.floor(Date.now() / 1000)
      return new SignJWT({ iat, iss, aud, sub, ...payload, ...(ttl ? { exp: iat + ttl } : {}) })
        .setProtectedHeader({ alg: algorithm, typ: 'JWT', kid: key!.kid })
        .sign(key!.privateKey)
    },
    /** Returns null for any token that isn't valid now. Throws only when the secret itself is unusable. */
    async verify<T>(token: string, claims: Claims = {}): Promise<T | null> {
      const available = await loadAll()
      return check<T>(token, claims, ({ kid }) => available.get(kid!)?.publicKey)
    },
    /** Like `verify`, but only for a token without a `kid`, which is tried against every key. */
    async verifyWithoutKid<T>(token: string, claims: Claims = {}): Promise<T | null> {
      for (const { publicKey } of (await loadAll()).values()) {
        const payload = await check<T>(token, claims, (header) => ('kid' in header ? undefined : publicKey))
        if (payload) return payload
      }
      return null
    },
    async jwks(): Promise<JSONWebKeySet> {
      return { keys: [...(await loadAll()).values()].flatMap(({ jwk }) => (jwk ? [{ ...jwk }] : [])) }
    },
  }
}

function secretBytes(secret: string, algorithm: 'ES256' | 'HS256'): Uint8Array<ArrayBuffer> {
  if (algorithm === 'HS256') {
    const bytes = encoder.encode(secret)
    if (bytes.length < 32)
      throw new GauConfigError('HS256 secrets must be at least 32 bytes. Use `bunx gau secret` to generate one.')
    return bytes
  }
  try {
    return new Uint8Array(base64url.decode(secret))
  } catch (cause) {
    throw new GauConfigError('Invalid secret. Must be a base64url-encoded PKCS#8 private key for ES256.', cause)
  }
}

/** Prepares the cached keys of one auth instance: its session keys, and HMAC keys derived per purpose. */
export function prepareJWT(secret: string | readonly string[] = [], algorithm: 'ES256' | 'HS256' = 'HS256') {
  const roots = (typeof secret === 'string' ? [secret] : secret).map((value) => secretBytes(value, algorithm))
  const esKeys = algorithm === 'ES256' ? roots.map((root) => lazy(() => importKeyPair(root))) : []

  function hmacRing(purpose?: string) {
    return keyRing(
      'HS256',
      roots.map((root, index) =>
        lazy(async () => {
          await esKeys[index]?.()
          const key = purpose
            ? await deriveHmacKey(root, purpose, ['sign', 'verify'])
            : await crypto.subtle.importKey('raw', root, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
          const idKey = await deriveHmacKey(root, 'gau:jwt:kid', ['sign'])
          const id = await crypto.subtle.sign('HMAC', idKey, encoder.encode(purpose ?? 'gau:session'))
          return { kid: base64url.encode(new Uint8Array(id)), privateKey: key, publicKey: key }
        }),
      ),
    )
  }

  return {
    ...(algorithm === 'ES256' ? keyRing(algorithm, esKeys) : hmacRing()),
    hmacRing,
    async deriveKey(purpose: string) {
      if (!roots[0]) throw new GauConfigError('Set jwt.secret in createAuth().')
      await esKeys[0]?.()
      return deriveHmacKey(roots[0], purpose, ['sign', 'verify'])
    },
  }
}

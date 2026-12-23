import type { JWTPayload } from 'jose'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

export const personalTenant = '9188040d-6c67-4c5b-b112-36a304b66dad'
export const workTenant = '53873fc1-f984-4d55-94c5-aeb624e32dd2'
export const workObjectId = '3f2b8c1a-5d4e-4a7b-9c2d-1e0f6a8b9c7d'
export const microsoftIssuer = (tenant: string) => `https://login.microsoftonline.com/${tenant}/v2.0`
const keys = generateKeyPair('RS256')

export async function microsoftFixture() {
  const { privateKey, publicKey } = await keys
  const jwk = { ...await exportJWK(publicKey), kid: 'microsoft-key', use: 'sig', issuer: microsoftIssuer('{tenantid}') }
  async function sign(overrides: JWTPayload = {}, key = privateKey, alg = 'RS256') {
    const now = Math.floor(Date.now() / 1000)
    return new SignJWT({
      aud: 'test-client-id',
      oid: workObjectId,
      sub: 'pairwise-sub',
      tid: workTenant,
      iss: microsoftIssuer(workTenant),
      iat: now,
      nbf: now - 60,
      exp: now + 300,
      ...overrides,
    }).setProtectedHeader({ alg, kid: jwk.kid }).sign(key)
  }
  return { jwk, sign }
}

import type { JWTPayload } from 'jose'
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'
import { GauConfigError } from '../core/errors'
import { authorizationCodeGrant, readProviderObject, refreshTokens, requestTokens, resolveClientAuthentication, secureEndpoint } from './codeFlow'
import { isProviderSubject } from './utils'

/** Allowed difference between our clock and the issuer's when checking ID token times. */
export const CLOCK_SKEW_SECONDS = 60

export type OIDCClientAuthentication =
  | { tokenEndpointAuthMethod?: 'none'; clientSecret?: never }
  | { tokenEndpointAuthMethod: 'client_secret_basic' | 'client_secret_post'; clientSecret: string }

export type OIDCClientConfig = OIDCClientAuthentication & {
  issuer: string
  clientId: string
  /** Defaults to RS256. Discovery cannot widen this allowlist. */
  signingAlgorithms?: string[]
  fetch?: typeof fetch
}

export interface OIDCDiscovery {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  userinfo_endpoint?: string
  jwks_uri: string
  id_token_signing_alg_values_supported: string[]
  token_endpoint_auth_methods_supported?: string[]
}

export interface OIDCTokenResponse {
  id_token?: string
  access_token?: string
  refresh_token?: string
  token_type?: string
  scope?: string
  expires_in?: number
  [key: string]: unknown
}

/** Shared discovery, token exchange, and signature verification for web and local OIDC clients. */
export function createOIDCClient(config: OIDCClientConfig) {
  const issuer = secureEndpoint(config.issuer)
  if (new URL(issuer).search || !config.clientId?.trim()) throw new GauConfigError('Invalid OIDC client configuration')
  const auth = resolveClientAuthentication({
    clientSecret: config.clientSecret,
    tokenEndpointAuthMethod: config.tokenEndpointAuthMethod ?? 'none',
  })
  const algorithms = [...(config.signingAlgorithms ?? ['RS256'])]
  if (
    !algorithms.length ||
    algorithms.some(
      (algorithm) =>
        !['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'].includes(algorithm),
    )
  )
    throw new GauConfigError('Unsupported ID token signing algorithm')
  const request: typeof fetch = (...args) => (config.fetch ?? globalThis.fetch)(...args)
  let discovery: Promise<OIDCDiscovery> | undefined
  let discoveryExpiresAt = 0
  let jwks: ReturnType<typeof createRemoteJWKSet> | undefined
  let jwksUri: string | undefined

  async function getDiscovery(): Promise<OIDCDiscovery> {
    if (!discovery || discoveryExpiresAt <= Date.now()) {
      discoveryExpiresAt = Date.now() + 60 * 60 * 1000
      discovery = (async () => {
        const response = await request(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, {
          headers: { Accept: 'application/json' },
          redirect: 'manual',
        })
        if (!response.ok) throw new Error('OIDC discovery failed')
        const data = (await response.json()) as OIDCDiscovery
        if (data.issuer !== issuer) throw new Error('OIDC discovery issuer mismatch')
        secureEndpoint(data.authorization_endpoint)
        secureEndpoint(data.token_endpoint)
        secureEndpoint(data.jwks_uri)
        if (data.userinfo_endpoint !== undefined) secureEndpoint(data.userinfo_endpoint)
        if (
          !Array.isArray(data.id_token_signing_alg_values_supported) ||
          !algorithms.some((algorithm) => data.id_token_signing_alg_values_supported.includes(algorithm))
        )
          throw new Error('OIDC discovery has no supported signing algorithm')
        const methods = data.token_endpoint_auth_methods_supported ?? ['client_secret_basic']
        if (!Array.isArray(methods) || !methods.includes(auth.tokenEndpointAuthMethod))
          throw new Error('Token endpoint authentication method is not supported')
        return data
      })()
      // Retry failed discovery rather than caching an error for an hour.
      discovery.catch(() => {
        discovery = undefined
      })
    }
    return discovery
  }

  const tokenEndpoint = (metadata: OIDCDiscovery) =>
    ({ fetch: request, url: metadata.token_endpoint, clientId: config.clientId, auth })

  async function exchangeAuthorizationCode(options: {
    code: string
    codeVerifier: string
    redirectUri: string
  }): Promise<OIDCTokenResponse> {
    const params = authorizationCodeGrant(options.code, options.codeVerifier, options.redirectUri)
    const metadata = await getDiscovery()
    return await requestTokens(tokenEndpoint(metadata), params, 'OIDC token exchange failed') as OIDCTokenResponse
  }

  async function refreshAccessToken(refreshToken: string) {
    return refreshTokens(tokenEndpoint(await getDiscovery()), refreshToken)
  }

  /** Empty when the issuer has no userinfo endpoint or the request fails. */
  async function fetchUserinfo(accessToken: string): Promise<Record<string, unknown>> {
    const { userinfo_endpoint } = await getDiscovery()
    if (!userinfo_endpoint) return {}
    try {
      const response = await request(userinfo_endpoint, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${accessToken}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      })
      return await readProviderObject(response, 'OIDC userinfo request failed')
    } catch {
      return {}
    }
  }

  async function verifyIdToken(idToken: string, expectedNonce: string): Promise<JWTPayload> {
    if (typeof idToken !== 'string' || !idToken || !expectedNonce) throw new Error('Missing ID token or nonce')
    const metadata = await getDiscovery()
    if (!jwks || jwksUri !== metadata.jwks_uri) {
      jwksUri = metadata.jwks_uri
      jwks = createRemoteJWKSet(new URL(jwksUri), { [customFetch]: request })
    }
    const { payload } = await jwtVerify(idToken, jwks, {
      issuer,
      audience: config.clientId,
      algorithms: algorithms.filter((algorithm) => metadata.id_token_signing_alg_values_supported.includes(algorithm)),
      requiredClaims: ['sub', 'exp', 'iat', 'nonce'],
      clockTolerance: CLOCK_SKEW_SECONDS,
    })
    const now = Math.floor(Date.now() / 1000)
    if (
      !isProviderSubject(payload.sub) ||
      typeof payload.iat !== 'number' ||
      !Number.isFinite(payload.iat) ||
      payload.iat > now + CLOCK_SKEW_SECONDS ||
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp) ||
      payload.exp <= payload.iat ||
      payload.nonce !== expectedNonce
    )
      throw new Error('Invalid OIDC identity claims')
    if (
      (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== config.clientId) ||
      (payload.azp !== undefined && payload.azp !== config.clientId)
    )
      throw new Error('Invalid ID token authorized party')
    return payload
  }

  return { getDiscovery, exchangeAuthorizationCode, refreshAccessToken, verifyIdToken, fetchUserinfo }
}

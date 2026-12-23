import type { AuthUser, Built, InferredConfig, OAuth2Provider, OAuthProviderConfig } from '../index'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { ErrorCodes, GauConfigError, GauError } from '../../core/errors'
import { codeFlowProvider } from '../codeFlow'
import { CLOCK_SKEW_SECONDS } from '../oidc'
import { fetchProfileJson, isProviderSubject, requireSubject } from '../utils'

// https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc
const PERSONAL_TENANT_ID = '9188040d-6c67-4c5b-b112-36a304b66dad'
const TENANT_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const AUTHORITY = 'https://login.microsoftonline.com'

// https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow#request-an-authorization-code
export interface MicrosoftConfig extends OAuthProviderConfig {
  tenant?: 'common' | 'organizations' | 'consumers' | (string & {})
  prompt?: 'login' | 'none' | 'consent' | 'select_account' | (string & {})
  /** Prevent email matching from linking Microsoft sign-ins to existing users, even when linking.byVerifiedEmail is enabled. */
  allowEmailAutoLink?: false
}

function stringClaim(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function verifiedEmail(claims: Record<string, unknown>): string | null {
  const member = claims.acct === 0 || claims.acct === '0'
  const personal = claims.tid === PERSONAL_TENANT_ID
  if (!member && !(personal && claims.acct === undefined)) return null
  return personal || claims.xms_edov === true ? stringClaim(claims.email) : null
}

function createIdTokenVerifier(tenant: string, clientId: string) {
  const jwks = createRemoteJWKSet(new URL(`${AUTHORITY}/${tenant}/discovery/v2.0/keys`))
  let domainIssuer: { issuer: string; expiresAt: number } | undefined

  async function acceptsTenant(tid: string, issuer: string) {
    if (tenant === 'common') return true
    if (tenant === 'consumers') return tid === PERSONAL_TENANT_ID
    if (tenant === 'organizations') return tid !== PERSONAL_TENANT_ID
    if (TENANT_ID.test(tenant)) return tid === tenant
    // Domain aliases resolve to an issuer containing the organization's tenant GUID.
    if (!domainIssuer || domainIssuer.expiresAt <= Date.now()) {
      const metadata = await fetchProfileJson(await fetch(`${AUTHORITY}/${tenant}/v2.0/.well-known/openid-configuration`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      }))
      if (metadata.issuer !== issuer) return false
      domainIssuer = { issuer, expiresAt: Date.now() + 60 * 60 * 1000 }
    }
    return domainIssuer.issuer === issuer
  }

  return async (idToken: string) => {
    try {
      const { payload, protectedHeader } = await jwtVerify(idToken, jwks, {
        algorithms: ['RS256'],
        audience: clientId,
        requiredClaims: ['iss', 'tid', 'sub', 'iat', 'exp'],
        clockTolerance: CLOCK_SKEW_SECONDS,
      })
      const { tid, iss, iat, exp, aud, azp, sub } = payload
      if (
        typeof tid !== 'string' || !TENANT_ID.test(tid) || iss !== `${AUTHORITY}/${tid}/v2.0` ||
        aud !== clientId || (azp !== undefined && azp !== clientId) || !isProviderSubject(sub) ||
        typeof iat !== 'number' || !Number.isFinite(iat) || iat > Date.now() / 1000 + CLOCK_SKEW_SECONDS ||
        typeof exp !== 'number' || !Number.isFinite(exp) || exp <= iat
      )
        throw new Error('Invalid Microsoft identity claims')

      // Microsoft's shared JWKS includes keys restricted to a single tenant.
      const keys = jwks.jwks()?.keys.filter(key => key.kid === protectedHeader.kid)
      const key = keys?.[0]
      if (
        !protectedHeader.kid || keys?.length !== 1 || !key || !('issuer' in key) ||
        (key.issuer !== `${AUTHORITY}/{tenantid}/v2.0` && key.issuer !== iss) ||
        !(await acceptsTenant(tid.toLowerCase(), iss))
      )
        throw new Error('Invalid Microsoft issuer')
      return payload
    }
    catch {
      throw new GauError(ErrorCodes.TOKEN_INVALID, { cause: new Error('Microsoft returned an invalid ID token') })
    }
  }
}

function getUser(claims: Record<string, unknown>): AuthUser {
  // oid is the same in every app, unlike sub. A personal account's oid is its 16 character ID padded into a GUID.
  const oid = requireSubject(claims.oid)
  const id = claims.tid === PERSONAL_TENANT_ID && oid.startsWith('00000000-0000-0000-')
    ? oid.slice(19).replace('-', '').toLowerCase()
    : oid

  return {
    id,
    name: stringClaim(claims.name) ?? '',
    email: stringClaim(claims.email) ?? stringClaim(claims.preferred_username),
    emailVerified: verifiedEmail(claims) !== null,
    // Microsoft serves photos only with an access token, so there is no public URL to store.
    avatar: null,
    raw: claims,
  }
}

export function Microsoft<const TId extends string = 'microsoft', const TLinkOnly extends boolean = false>(config: MicrosoftConfig & InferredConfig<TId, TLinkOnly>): Built<OAuth2Provider<TId>, TLinkOnly>
export function Microsoft(config: MicrosoftConfig): OAuth2Provider {
  const tenant = (config.tenant ?? 'common').toLowerCase()
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(tenant))
    throw new GauConfigError('Microsoft tenant must be a tenant ID, domain, common, organizations or consumers')
  const verifyIdToken = createIdTokenVerifier(tenant, config.clientId)
  const scopes = config.scopes ?? ['openid', 'profile', 'email']
  const missing = ['openid', 'profile'].filter(required => !scopes.some(scope => scope.toLowerCase() === required))
  if (missing.length)
    throw new GauConfigError(`Microsoft scopes must include openid and profile, so gau can read the user from the ID token. Add ${missing.join(' and ')} to the scopes.`)

  return codeFlowProvider({
    ...config,
    id: config.id ?? 'microsoft',
    scopes,
    params: { ...(config.prompt && { prompt: config.prompt }), ...config.params },
    authorizationEndpoint: `${AUTHORITY}/${tenant}/oauth2/v2.0/authorize`,
    tokenEndpoint: `${AUTHORITY}/${tenant}/oauth2/v2.0/token`,
    auth: { tokenEndpointAuthMethod: 'client_secret_post', clientSecret: config.clientSecret },
    refresh: { scope: scopes.join(' ') },
    readUser: async ({ idToken }) => getUser(await verifyIdToken(idToken ?? '')),
  })
}

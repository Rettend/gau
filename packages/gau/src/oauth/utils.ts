import type { OAuthTokens } from './index'
import { ErrorCodes, GauError } from '../core/errors'

/** Reads a profile response. A failed status or a body that is not a JSON object is refused without echoing the body. */
export async function fetchProfileJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok)
    throw new GauError(ErrorCodes.TOKEN_INVALID, { cause: new Error(`Profile request failed with status ${response.status}`) })
  const data: unknown = await response.json().catch(() => null)
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new GauError(ErrorCodes.TOKEN_INVALID, { cause: new Error('Profile response was not a JSON object') })
  return data as Record<string, unknown>
}

/** True for a usable provider account ID. A string that spells a missing value is never an ID. */
export function isProviderSubject(value: unknown): value is string {
  if (typeof value !== 'string')
    return false
  const id = value.trim().toLowerCase()
  return id !== '' && id !== 'undefined' && id !== 'null'
}

/** Returns the provider account ID from a profile, or throws. `integer` accepts a whole-number ID and converts it to a string. */
export function requireSubject(value: unknown, type: 'string' | 'integer' = 'string'): string {
  const subject = type === 'integer'
    ? typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : undefined
    : value
  if (!isProviderSubject(subject))
    throw new GauError(ErrorCodes.TOKEN_INVALID, { cause: new Error('Profile response did not contain an account ID') })
  return subject
}

/** Reads a token endpoint response. `expires_in` becomes an expiry in epoch seconds. */
export function toOAuthTokens(data: Record<string, unknown>): OAuthTokens {
  const expiresIn = typeof data.expires_in === 'number' || typeof data.expires_in === 'string' ? Number(data.expires_in) : Number.NaN
  const text = (value: unknown) => typeof value === 'string' && value ? value : null
  return {
    accessToken: text(data.access_token),
    refreshToken: text(data.refresh_token),
    expiresAt: Number.isFinite(expiresIn) ? Math.floor(Date.now() / 1000) + Math.floor(expiresIn) : null,
    idToken: text(data.id_token),
    tokenType: text(data.token_type),
    scope: text(data.scope),
  }
}

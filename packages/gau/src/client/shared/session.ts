import type { GauSession } from '../../core/types'
import { ErrorCodes, GauClientError } from './errors'
import { isRecord, readAuthJson, requestAuth } from './request'

/** Enough to tell a session response from another server's, for example behind a wrong `baseUrl`. */
function isSession(value: unknown): value is GauSession {
  if (!isRecord(value) || ![value.providers, value.linkProviders].every(Array.isArray))
    return false
  const { user, session, accounts } = value
  if (user === null) return session === null && accounts === null
  return isRecord(user) && typeof user.id === 'string' && isRecord(session) && Array.isArray(accounts)
}

export async function requestSession<TProviders extends string>(
  url: string,
  init: RequestInit,
  guestOnly = false,
): Promise<{ session: GauSession<TProviders>; response: Response }> {
  const response = await requestAuth(url, init)
  const session = await readAuthJson(response)
  if (!isSession(session) || (guestOnly && session.user !== null))
    throw new GauClientError(ErrorCodes.INVALID_SESSION, response.status)
  return { session: session as GauSession<TProviders>, response }
}

export function isRejectedSession(error: unknown): boolean {
  return error instanceof GauClientError && error.status === 401 && error.code === ErrorCodes.SESSION_INVALID
}

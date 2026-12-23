import type { Auth } from '../createAuth'
import type { User } from '../types'
import { s256 } from '../encoding'
import { ErrorCodes, GauError } from '../errors'
import { issueOneTimeRecord, readOneTimeRecord } from './oneTimeRecord'

const PURPOSE = 'session-exchange'
const EXCHANGE_TTL_MS = 60_000

export function validateClientChallenge(challenge: string): void {
  if (!/^[\w-]{43}$/.test(challenge)) throw new GauError(ErrorCodes.INVALID_REQUEST, 'Invalid PKCE challenge')
}

export function usesSessionExchange(auth: Auth, requestUrl: URL, redirectUrl: URL, challenge?: string | null): boolean {
  return (
    auth.session.strategy === 'token' ||
    (auth.session.strategy !== 'cookie' &&
      Boolean(challenge || !['http:', 'https:'].includes(redirectUrl.protocol) || requestUrl.origin !== redirectUrl.origin))
  )
}

interface SessionExchangeGrant {
  userId: string
  sessionVersion: number
  challenge: string
}

export function issueSessionExchange(
  auth: Auth,
  user: Pick<User, 'id' | 'sessionVersion'>,
  challenge: string,
): Promise<string> {
  const grant: SessionExchangeGrant = { userId: user.id, sessionVersion: user.sessionVersion, challenge }
  return issueOneTimeRecord(auth, PURPOSE, grant, Date.now() + EXCHANGE_TTL_MS)
}

/** A wrong verifier leaves the code usable, so guessing can't cancel someone's sign-in. */
export async function consumeSessionExchange(
  auth: Auth,
  code: string,
  codeVerifier: string,
): Promise<SessionExchangeGrant> {
  if (!/^[\w.~-]{43,128}$/.test(codeVerifier)) throw new GauError(ErrorCodes.CODE_VERIFIER_INVALID)
  const record = await readOneTimeRecord<SessionExchangeGrant>(auth, PURPOSE, code)
  if (!record) throw new GauError(ErrorCodes.TOKEN_EXPIRED, 'Invalid or expired code')
  if ((await s256(codeVerifier)) !== record.value.challenge) throw new GauError(ErrorCodes.CODE_VERIFIER_INVALID)
  if (!(await record.consume())) throw new GauError(ErrorCodes.TOKEN_EXPIRED, 'Invalid or expired code')
  return record.value
}

import type { OAuthProvider } from '../../oauth'
import type { Cookies } from '../cookies'
import type { Auth } from '../createAuth'
import { authInternals } from '../authInternals'
import { cookieName, cookiePolicy, CSRF_MAX_AGE } from '../cookies'
import { ErrorCodes, GauError } from '../errors'

export type OAuthTransaction = {
  providerId: string
  state: string
  redirectTo: string
  callbackUri: string
  codeVerifier?: string
  nonce?: string
  clientChallenge?: string
  linkUserId?: string
  /** Set when an app started the link with a link code, so the callback can't rely on the browser's session. */
  linkSessionVersion?: number
}

/** The message fits sign-ins and links, because without the cookie nothing says which one it was. */
export function invalidAttempt(): GauError {
  return new GauError(ErrorCodes.CSRF_INVALID, 'This request is no longer valid. Go back and try again.')
}

function transactionCookie(auth: Auth, state: string): string {
  return cookieName(auth, `oauth-transaction-${state.slice(0, 16)}`)
}

export async function storeOAuthTransaction(
  auth: Auth,
  cookies: Cookies,
  transaction: OAuthTransaction,
  maxAge = CSRF_MAX_AGE,
): Promise<void> {
  const signer = authInternals(auth).oauthTransactions
  if (!signer) throw new GauError(ErrorCodes.INTERNAL_ERROR)
  const value = await signer.sign({ ...transaction, exp: Math.floor(Date.now() / 1000) + maxAge })
  if (value.length > 3800) throw new GauError(ErrorCodes.INVALID_REQUEST, 'OAuth transaction is too large.')
  cookies.set(transactionCookie(auth, transaction.state), value, { ...cookiePolicy(auth, 'flow'), maxAge })
}

/** Takes the attempt out of the browser, so it finishes once. Providers refuse a second use of the code or assertion. */
export async function consumeOAuthTransaction(
  auth: Auth,
  cookies: Cookies,
  provider: OAuthProvider,
  state: string | undefined,
): Promise<OAuthTransaction> {
  if (!state || !/^[\w-]{43}$/.test(state)) throw invalidAttempt()
  const name = transactionCookie(auth, state)
  const value = cookies.get(name)
  if (!value) throw invalidAttempt()
  cookies.delete(name, cookiePolicy(auth, 'flow'))
  const transaction = await authInternals(auth).oauthTransactions?.verify<OAuthTransaction>(value)
  if (transaction?.state !== state || transaction.providerId !== provider.id) throw invalidAttempt()
  return transaction
}

/** Clears the browser's unfinished attempts if there are more than `allowed`. */
export function clearOAuthTransactions(
  auth: Auth,
  cookies: Cookies,
  requestCookies: Map<string, string>,
  allowed = 0,
): void {
  const prefix = cookieName(auth, 'oauth-transaction-')
  const names = [...requestCookies.keys()].filter((name) => name.startsWith(prefix))
  if (names.length <= allowed) return
  for (const name of names) cookies.delete(name, cookiePolicy(auth, 'flow'))
}

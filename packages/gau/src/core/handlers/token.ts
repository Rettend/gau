import type { Auth } from '../createAuth'
import { authInternals } from '../authInternals'
import { ErrorCodes, GauError } from '../errors'
import { json } from '../response'
import { readJsonBody } from './body'
import { consumeSessionExchange } from './sessionExchange'

export async function handleToken(request: Request, auth: Auth): Promise<Response> {
  if (request.method !== 'POST') throw new GauError(ErrorCodes.METHOD_NOT_ALLOWED)

  const body = await readJsonBody(request)

  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    !('code' in body) ||
    typeof body.code !== 'string' ||
    !body.code ||
    !('codeVerifier' in body) ||
    typeof body.codeVerifier !== 'string' ||
    !body.codeVerifier
  )
    throw new GauError(ErrorCodes.INVALID_REQUEST, 'Missing code or codeVerifier', { status: 400 })

  const { userId, sessionVersion } = await consumeSessionExchange(auth, body.code, body.codeVerifier)
  const user = await auth.adapter.getUser(userId)
  // Signing out everywhere also ends a sign-in that hasn't fetched its token yet.
  if (!user || user.sessionVersion !== sessionVersion)
    throw new GauError(ErrorCodes.TOKEN_INVALID, 'Invalid or expired code')
  const { token } = await authInternals(auth).kit.mintSession(user)
  return json({ token })
}

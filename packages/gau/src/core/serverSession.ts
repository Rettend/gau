import type { Auth } from './createAuth'
import type { ClientSessionOf, ServerSessionOf } from './types'
import { toClientSession } from './clientSession'
import { getSessionTokenFromRequest } from './utils'

/** Reads and validates the request's session once, on first use. */
export function createRequestSessionCache<TAuth extends Auth>(auth: TAuth, request: Request) {
  let cachedServer: Promise<ServerSessionOf<TAuth> | null> | undefined
  let cachedClient: Promise<ClientSessionOf<TAuth>> | undefined

  async function readServerSession() {
    const { token } = getSessionTokenFromRequest(request, auth)
    return token ? await auth.validateSession(token) as ServerSessionOf<TAuth> | null : null
  }

  const getServerSession = () => cachedServer ??= readServerSession()
  const getSession = () => cachedClient ??= getServerSession().then(session => toClientSession(session, auth))

  return { getServerSession, getSession }
}

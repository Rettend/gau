import type { Auth } from './createAuth'
import type { ClientSessionOf, ServerSessionOf } from './types'
import type { PendingResponse } from './handlers/session'
import { createHandler } from './handler'
import { refreshRequestSession, writeRefreshedSession } from './handlers/session'
import { matchAuthPath } from './publicURL'
import { createRequestSessionCache } from './serverSession'

export interface GauWebLocals<TAuth = unknown> {
  /** Client-safe session. This value may be serialized. */
  getSession: () => Promise<ClientSessionOf<TAuth>>
  /** Verified claims and linked-account tokens, or null when signed out. Never serialize it. */
  getServerSession: () => Promise<ServerSessionOf<TAuth> | null>
}

/** Request-scoped sessions and Fetch handlers for server-rendered applications. */
export function createWebAuth<TAuth extends Auth>(auth: TAuth) {
  const sessions = new WeakMap<Request, ReturnType<typeof createRequestSessionCache<TAuth>>>()
  function session(request: Request) {
    let cached = sessions.get(request)
    if (!cached) {
      cached = createRequestSessionCache(auth, request)
      sessions.set(request, cached)
    }
    return cached
  }
  return {
    handle: createHandler(auth),
    attach<TLocals extends object>(locals: TLocals, request: Request) {
      return Object.assign(locals, session(request))
    },
    getSession: (request: Request) => session(request).getSession(),
    getServerSession: (request: Request) => session(request).getServerSession(),
    async refresh(
      request: Request,
      next: () => Response | Promise<Response>,
      getPendingResponse?: () => PendingResponse,
    ): Promise<Response> {
      // GET /session refreshes on its own, so auth routes never refresh twice.
      if (auth.session.refresh === false || matchAuthPath(auth, new URL(request.url).pathname) !== undefined)
        return next()

      const refreshed = await refreshRequestSession(auth, request)
      const response = await next()
      if (!refreshed) return response
      return writeRefreshedSession(auth, refreshed, response, getPendingResponse?.())
    },
  }
}

import type { RequestEvent, ResponseStub } from '@solidjs/web'
import type { Auth } from '../core/createAuth'
import type { GauWebLocals } from '../core/webAuth'
import { getRequestEvent } from '@solidjs/web'
import { createWebAuth } from '../core/webAuth'
import { REFRESHED_TOKEN_HEADER } from '../core/response'

export { REFRESHED_TOKEN_HEADER }

export interface SolidAPIEvent {
  request: Request
  params?: Record<string, string>
  [key: string]: unknown
}

export type SolidMiddlewareNext = (request?: Request) => Response | Promise<Response>
export type SolidMiddleware = (
  event: Request | RequestEvent,
  next: SolidMiddlewareNext,
) => Response | Promise<Response>

/** Request-local Gau session helpers suitable for `@solidjs/web` augmentation. */
export type GauSolidLocals<TAuth = unknown> = GauWebLocals<TAuth>

/** Creates Solid start-mode route handlers and middleware that attaches request-local sessions. */
export function SolidAuth<TAuth extends Auth>(auth: TAuth) {
  const web = createWebAuth(auth)
  const handler = (event: SolidAPIEvent) => web.handle(event.request)
  const middleware: SolidMiddleware = (input, next) => {
    const event: (RequestEvent & { response?: ResponseStub }) | undefined =
      input instanceof Request ? getRequestEvent() : input
    if (!event)
      throw new Error('Gau Solid auth middleware requires an active @solidjs/web request event.')

    const request = input instanceof Request ? input : event.request
    web.attach(event.locals, request)
    return web.refresh(request, () => next(), () => ({ responseStub: event.response }))
  }

  return { ...web, GET: handler, POST: handler, OPTIONS: handler, middleware }
}

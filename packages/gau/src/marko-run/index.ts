import type { Auth } from '../core/createAuth'
import type { GauWebLocals } from '../core/webAuth'
import { createWebAuth } from '../core/webAuth'

export type GauMarkoRunLocals<TAuth = unknown> = GauWebLocals<TAuth>

/** Use middleware with Run.ALL, and pass only client-safe session data to next(data). */
export function MarkoRunAuth<TAuth extends Auth>(auth: TAuth) {
  const web = createWebAuth(auth)
  const handler = (ctx: { request: Request }) => web.handle(ctx.request)

  // Marko brands the type of the response from next().
  function middleware(ctx: { request: Request }, next: () => unknown): Promise<Response> {
    web.attach(ctx, ctx.request)
    return web.refresh(ctx.request, next as () => Promise<Response>)
  }

  return { ...web, GET: handler, POST: handler, OPTIONS: handler, middleware }
}

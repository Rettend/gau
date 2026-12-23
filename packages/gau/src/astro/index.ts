import type { APIRoute, MiddlewareHandler } from 'astro'
import type { Auth } from '../core/createAuth'
import type { GauWebLocals } from '../core/webAuth'
import { createWebAuth } from '../core/webAuth'

export type GauAstroLocals<TAuth = unknown> = GauWebLocals<TAuth>

export function AstroAuth<TAuth extends Auth>(auth: TAuth) {
  const web = createWebAuth(auth)
  const handler: APIRoute = (ctx) => web.handle(ctx.request)
  const onRequest = ((ctx, next) => {
    web.attach(ctx.locals, ctx.request)
    return web.refresh(ctx.request, () => next(), () => ({ setCookies: ctx.cookies.headers() }))
  }) satisfies MiddlewareHandler

  return { ...web, GET: handler, POST: handler, OPTIONS: handler, onRequest }
}

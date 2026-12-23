import type { Handle, RequestHandler } from '@sveltejs/kit'
import type { Auth } from '../core/createAuth'
import type { GauWebLocals } from '../core/webAuth'
import { createWebAuth } from '../core/webAuth'

export { REFRESHED_TOKEN_HEADER } from '../core/response'

export type GauSvelteKitLocals<TAuth = unknown> = GauWebLocals<TAuth>

/** Creates SvelteKit route handlers and a hook that attaches request-local sessions. */
export function SvelteKitAuth<TAuth extends Auth>(auth: TAuth) {
  const web = createWebAuth(auth)
  const handler: RequestHandler = (event) => web.handle(event.request)
  const handle: Handle = ({ event, resolve }) => {
    web.attach(event.locals, event.request)
    // SvelteKit adds cookies set through event.cookies to the headers before resolve returns.
    return web.refresh(event.request, () => resolve(event))
  }

  return { ...web, GET: handler, POST: handler, OPTIONS: handler, handle }
}

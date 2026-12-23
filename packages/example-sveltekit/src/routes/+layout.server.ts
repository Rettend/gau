import type { LayoutServerLoad } from './$types'
import { auth } from '$lib/server/auth'

export const load: LayoutServerLoad = async ({ locals, request }) => {
  return {
    session: await locals.getSession(),
    lastUsedProvider: auth.getLastUsedProvider(request),
  }
}

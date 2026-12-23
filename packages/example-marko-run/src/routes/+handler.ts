import { auth, gau } from '../server/auth'

export const GET = Run.GET(async ({ request }, next) => next({
  session: await gau.getSession(request),
  lastUsedProvider: auth.getLastUsedProvider(request),
}))

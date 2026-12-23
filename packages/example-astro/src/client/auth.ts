import type { ClientSessionOf } from '@rttnd/gau'
import type { auth } from '../server/auth'
import { createAuthClient } from '@rttnd/gau/client/vanilla'
import { lastUsedProviderClient } from '@rttnd/gau/plugins/lastUsedProvider/client'

export type Session = ClientSessionOf<typeof auth>

export const createPlugins = (initial: string | null) => ({ lastUsedProvider: lastUsedProviderClient({ initial }) })

let client: ReturnType<typeof createAuthClient<unknown, ReturnType<typeof createPlugins>>> | undefined

export function getBrowserClient(session: Session, plugins: ReturnType<typeof createPlugins>) {
  if (import.meta.env.SSR) return undefined
  return (client ??= createAuthClient({ baseUrl: '/api/auth', session, plugins }))
}

import type { PluginKit, PluginSigner } from './plugins'
import { GauConfigError } from './errors'

interface AuthInternals {
  kit: PluginKit
  hashVerification: (value: string) => Promise<string>
  generateUserId: () => string
  oauthTransactions?: PluginSigner
}

/** Kept off the public type. A spread copy of auth keeps it, also from a duplicate module instance. */
export const AUTH_INTERNALS = Symbol.for('@rttnd/gau:internals')

export function authInternals(auth: object): AuthInternals {
  const internals = (auth as { [AUTH_INTERNALS]?: AuthInternals })[AUTH_INTERNALS]
  if (!internals) throw new GauConfigError('Expected an auth instance returned by createAuth().')
  return internals
}

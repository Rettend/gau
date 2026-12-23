import type { Auth, ProviderIds, SignInProviderIds } from './createAuth'
import type { ClientSessionOf, ClientUser, GauServerSession, User } from './types'
import { canChangeLogins, pluginSessionFields, pluginUserFields } from './plugins'

export function toClientSession<TAuth extends Auth>(
  serverSession: GauServerSession | null,
  auth: TAuth,
): ClientSessionOf<TAuth> {
  const allProviders = [...auth.providerMap.keys()] as ProviderIds<TAuth>[]
  const providers = allProviders.filter((id): id is typeof id & SignInProviderIds<TAuth> => !auth.providerMap.get(id)?.linkOnly)
  if (!serverSession)
    return { user: null, session: null, accounts: null, providers, linkProviders: [] } as ClientSessionOf<TAuth>

  const { user, session, accounts } = serverSession
  const allowChanges = canChangeLogins(auth.plugins, serverSession)
  const linked = new Map<string, number>()
  const logins = new Set<string>(providers)
  let loginCount = 0
  for (const { provider } of accounts) {
    linked.set(provider, (linked.get(provider) ?? 0) + 1)
    if (logins.has(provider)) loginCount++
  }

  const { id: _, ...claims } = session
  const { sub, iat, exp } = claims
  return {
    user: toClientUser(user, auth),
    session: {
      ...pluginSessionFields(auth.plugins, Object.freeze(claims)),
      sub,
      ...(typeof iat === 'number' && { iat }),
      ...(typeof exp === 'number' && { exp }),
    },
    accounts: accounts.map(acc => ({
      provider: acc.provider,
      providerAccountId: acc.providerAccountId,
      canUnlink: allowChanges
        && accounts.length > 1
        && linked.get(acc.provider) === 1
        && !auth.linking.preventUnlink.includes(acc.provider)
        && (!logins.has(acc.provider) || loginCount > 1),
    })),
    providers,
    linkProviders: allowChanges ? allProviders.filter(id => !linked.has(id)) : [],
  } as ClientSessionOf<TAuth>
}

export function toClientUser(user: User, auth: Pick<Auth, 'plugins'>): ClientUser {
  const { id, name, email, emailVerified, image, role } = user
  return { ...pluginUserFields(auth.plugins, user), id, name, email, emailVerified, image, role }
}

import type { CreateUserContext } from '../../core/hooks'
import type { GauPlugin } from '../../core/plugins'
import type { User } from '../../core/types'
import { GauConfigError } from '../../core/errors'

export interface RolesOptions {
  /** Role for new users when resolveOnCreate returns undefined. Defaults to 'user'. */
  defaultRole?: string
  /** Choose a new user's initial role. Throw to refuse sign-in. */
  resolveOnCreate?: (context: CreateUserContext) => string | undefined | Promise<string | undefined>
  /** Roles treated as admin. Defaults to ['admin']. */
  adminRoles?: readonly string[]
  /** Users always treated as admin. Defaults to []. */
  adminUserIds?: readonly string[]
}

export interface ResolvedRoles {
  readonly defaultRole: string
  readonly adminRoles: readonly string[]
  readonly adminUserIds: readonly string[]
}

export interface RolesApi {
  readonly roles: ResolvedRoles
  isAdmin: (user: Pick<User, 'id' | 'role'>) => boolean
}

export type RolesPlugin = GauPlugin<'roles', { api: RolesApi, user: { isAdmin: boolean } }>

export function isAdminUser(user: Pick<User, 'id' | 'role'>, roles: Pick<ResolvedRoles, 'adminRoles' | 'adminUserIds'>): boolean {
  return roles.adminUserIds.includes(user.id) || (user.role != null && roles.adminRoles.includes(user.role))
}

export function roles({
  defaultRole = 'user', adminRoles = ['admin'], adminUserIds = [], resolveOnCreate,
}: RolesOptions = {}): RolesPlugin {
  const resolved = { defaultRole, adminRoles, adminUserIds }
  const isAdmin: RolesApi['isAdmin'] = (user) => isAdminUser(user, resolved)

  return {
    id: 'roles',
    init() {
      if (typeof defaultRole !== 'string' || !defaultRole.trim())
        throw new GauConfigError('Plugin "roles" defaultRole must be a nonempty string.')
      for (const key of ['adminRoles', 'adminUserIds'] as const) {
        const list = resolved[key]
        if (!Array.isArray(list) || list.some(value => typeof value !== 'string'))
          throw new GauConfigError(`Plugin "roles" ${key} must be an array of strings.`)
      }
      return { roles: resolved, isAdmin }
    },
    hooks: { onCreateUser: async context => ({ role: await resolveOnCreate?.(context) ?? defaultRole }) },
    user: user => ({ isAdmin: isAdmin(user) }),
  }
}

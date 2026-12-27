import type { Auth } from '../../core/createAuth'
import type { GauPlugin, PluginKit, PluginRoute } from '../../core/plugins'
import type { GauServerSession, User } from '../../core/types'
import type { RolesApi } from '../roles'
import type { ImpersonationClientActions, ImpersonationSession } from './shared'
import { cookieName, cookiePolicy, Cookies, parseCookies, setSessionEpoch } from '../../core/cookies'
import { ErrorCodes, GauConfigError, GauError } from '../../core/errors'
import { readJsonBody } from '../../core/handlers/body'
import { json } from '../../core/response'
import { getSessionTokenFromRequest } from '../../core/utils'
import { isAdminUser } from '../roles'
import { isImpersonating } from './shared'

export { SESSION_STASH_COOKIE_NAME } from '../../core/cookies'
export { type ImpersonationClientActions, type ImpersonationSession, isImpersonating } from './shared'

export interface ImpersonationOptions {
  /** Roles that can impersonate. Defaults to auth.roles.adminRoles. */
  allowedRoles?: readonly string[]
  /** Roles that cannot be impersonated. Defaults to auth.roles.adminRoles. */
  cannotImpersonate?: readonly string[]
  /** Maximum duration in seconds. Defaults to 3600. */
  maxTTL?: number
  /** Called before issuing the impersonation session. Throw to refuse. */
  onImpersonate?: (context: ImpersonateContext) => void | Promise<void>
  /** Mount the browser routes. Defaults to true. */
  routes?: boolean
}

export interface ImpersonateContext {
  adminUserId: string
  targetUserId: string
  reason?: string
  timestamp: number
  /** Present when impersonation started through the route. */
  request?: Request
}

export interface StartImpersonationOptions {
  ttl?: number
  reason?: string
}

export interface ImpersonationResult {
  token: string
  cookie: string
  originalCookie: string
  /** Every Set-Cookie header value to send to the browser. */
  cookies: string[]
  maxAge: number
}

export interface EndImpersonationResult {
  token: string
  cookie: string
  clearCookies: string[]
  /** Every Set-Cookie header value to send to the browser. */
  cookies: string[]
}

export interface ImpersonationApi {
  /** Trusted server entry point. With no original session, ending it issues a new admin session. */
  startImpersonation: (adminUserId: string, targetUserId: string, options?: StartImpersonationOptions) => Promise<ImpersonationResult>
  /** Null when there is no valid impersonation session, stash or admin. */
  endImpersonation: (request: Request) => Promise<EndImpersonationResult | null>
}

export type ImpersonationPlugin = GauPlugin<'impersonation', {
  api: ImpersonationApi
  session: ImpersonationSession
  claims: ImpersonationSession & { impersonatorVersion?: number }
  client: { actions: ImpersonationClientActions }
}>

interface BrowserSession {
  request: Request
  token: string
  expiresAt?: number
}

const STASH_TOKEN = 'gau:stash'

type Stash = {
  adminUserId: string
  sessionVersion: number
  impersonationId?: string
  originalToken?: string
}

function setStartCookies(auth: Auth, cookies: Cookies, session: { token: string; maxAge: number; stash: string }) {
  const { token, maxAge, stash } = session
  cookies.set(cookieName(auth, 'session'), token, { maxAge })
  cookies.set(cookieName(auth, 'session-stash'), stash, { ...cookiePolicy(auth, 'private'), maxAge })
  setSessionEpoch(auth, cookies, session)
}

function setEndCookies(auth: Auth, cookies: Cookies, session: { token: string; maxAge: number }) {
  const policy = cookiePolicy(auth, 'private')
  cookies.set(cookieName(auth, 'session'), session.token, { ...policy, maxAge: session.maxAge })
  cookies.delete(cookieName(auth, 'session-stash'), policy)
  setSessionEpoch(auth, cookies, session)
}

function requireCookieSession(request: Request, auth: Auth) {
  const { source, token } = getSessionTokenFromRequest(request, auth)
  if (!source || !token)
    throw new GauError(ErrorCodes.UNAUTHORIZED)
  if (source !== 'cookie')
    throw new GauError(ErrorCodes.INVALID_REQUEST, 'Impersonation routes need a cookie session.')
  return token
}

async function readStartBody(request: Request): Promise<StartImpersonationOptions & { userId: string }> {
  const body = await readJsonBody(request)
  if (!body || typeof body !== 'object' || !('userId' in body) || typeof body.userId !== 'string' || !body.userId.trim())
    throw new GauError(ErrorCodes.INVALID_REQUEST)
  const reason = 'reason' in body ? body.reason : undefined
  const ttl = 'ttl' in body ? body.ttl : undefined
  if ((reason !== undefined && typeof reason !== 'string') ||
    (ttl !== undefined && (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl <= 0)))
    throw new GauError(ErrorCodes.INVALID_REQUEST)
  return { userId: body.userId, reason, ttl }
}

export function impersonation({
  allowedRoles, cannotImpersonate, maxTTL = 3600, onImpersonate, routes: mountRoutes = true,
}: ImpersonationOptions = {}): ImpersonationPlugin {
  function canImpersonate(auth: Auth, user: User) {
    const { adminUserIds, adminRoles } = (auth as Auth & RolesApi).roles
    return isAdminUser(user, { adminUserIds, adminRoles: allowedRoles ?? adminRoles })
  }

  function isProtected(auth: Auth, user: User) {
    const { adminUserIds, adminRoles } = (auth as Auth & RolesApi).roles
    return isAdminUser(user, { adminUserIds, adminRoles: cannotImpersonate ?? adminRoles })
  }

  async function begin(
    auth: Auth,
    kit: PluginKit,
    adminUser: User,
    targetUserId: string,
    options: StartImpersonationOptions,
    original?: BrowserSession,
  ) {
    const { id: adminUserId, sessionVersion } = adminUser
    if (!canImpersonate(auth, adminUser)) throw new GauError(ErrorCodes.IMPERSONATION_NOT_ALLOWED)

    const targetUser = await auth.adapter.getUser(targetUserId)
    if (!targetUser) throw new GauError(ErrorCodes.USER_NOT_FOUND, `Target user "${targetUserId}" not found`)
    if (isProtected(auth, targetUser)) throw new GauError(ErrorCodes.IMPERSONATION_TARGET_PROTECTED)

    await onImpersonate?.({
      adminUserId, targetUserId, reason: options.reason, timestamp: Date.now(), ...(original && { request: original.request }),
    })
    const operator = await auth.adapter.getUser(adminUserId)
    if (!operator || operator.sessionVersion !== sessionVersion || !canImpersonate(auth, operator))
      throw new GauError(ErrorCodes.IMPERSONATION_NOT_ALLOWED)

    const now = Math.floor(Date.now() / 1000)
    const ttl = Math.min(options.ttl ?? maxTTL, maxTTL, (original?.expiresAt ?? Infinity) - now)
    if (ttl <= 0)
      throw new GauError(ErrorCodes.UNAUTHORIZED)
    const expiresAt = now + ttl
    const impersonationId = original && crypto.randomUUID()
    const issued = await kit.mintSession(targetUser, {
      data: {
        impersonatedBy: adminUserId, impersonationExpiresAt: expiresAt, impersonatorVersion: sessionVersion, impersonationId,
      },
      ttl,
    })
    const stash = await kit.signer(STASH_TOKEN).sign({
      adminUserId,
      sessionVersion,
      exp: expiresAt,
      impersonationId,
      originalToken: original?.token,
    })
    if (stash.length > 3800)
      throw new GauError(ErrorCodes.INVALID_REQUEST, 'Impersonation stash is too large.')
    return { ...issued, stash, expiresAt }
  }

  async function end(
    auth: Auth,
    kit: PluginKit,
    request: Request,
    getServerSession?: () => Promise<GauServerSession | null>,
  ) {
    const stashToken = parseCookies(request.headers.get('Cookie')).get(cookieName(auth, 'session-stash'))
    if (!stashToken)
      return null
    const { token } = getSessionTokenFromRequest(request, auth)
    if (!token)
      return null
    const current = await (getServerSession ? getServerSession() : auth.validateSession(token))
    const adminUserId = current?.session.impersonatedBy
    if (typeof adminUserId !== 'string' || typeof current?.session.impersonationExpiresAt !== 'number')
      return null

    const stash = await kit.signer(STASH_TOKEN).verify<Stash>(stashToken)
    if (stash?.adminUserId !== adminUserId || stash.impersonationId !== current.session.impersonationId) return null
    if (stash.impersonationId !== undefined) {
      if (!stash.originalToken)
        return null
      const original = await auth.validateSession(stash.originalToken)
      if (
        !original ||
        original.user.id !== adminUserId ||
        original.user.sessionVersion !== stash.sessionVersion ||
        !canImpersonate(auth, original.user) ||
        isImpersonating(original.session as ImpersonationSession)
      )
        return null
      const { exp } = original.session
      const maxAge = typeof exp === 'number' ? exp - Math.floor(Date.now() / 1000) : 400 * 24 * 60 * 60
      if (maxAge <= 0) return null
      // Without the epoch of an earlier refresh, which this browser no longer accepts.
      const data = { ...original.session, refreshEpoch: undefined }
      return kit.mintSession(original.user, { data, ttl: typeof exp === 'number' ? maxAge : 0 })
    }

    // Trusted ID-based starts have no original session to restore.
    const adminUser = await auth.adapter.getUser(adminUserId)
    if (!adminUser || adminUser.sessionVersion !== stash.sessionVersion || !canImpersonate(auth, adminUser)) return null
    return kit.mintSession(adminUser, { ttl: auth.session.ttl })
  }

  const routes: readonly PluginRoute[] = [
    {
      method: 'POST',
      path: '/start',
      async handler({ auth, request, cookies, kit, getServerSession }) {
        const originalToken = requireCookieSession(request, auth)
        const session = await getServerSession()
        if (!session || session.user.sessionVersion !== session.session.sessionVersion)
          throw new GauError(ErrorCodes.UNAUTHORIZED)
        if (isImpersonating(session.session as ImpersonationSession))
          throw new GauError(ErrorCodes.IMPERSONATION_NOT_ALLOWED, 'End the current impersonation first.')
        const { userId, ...options } = await readStartBody(request)
        const { exp } = session.session
        const { token, stash, expiresAt, maxAge } = await begin(auth, kit, session.user, userId, options, {
          request,
          token: originalToken,
          expiresAt: typeof exp === 'number' ? exp : undefined,
        })
        setStartCookies(auth, cookies, { token, stash, maxAge })
        return json({ impersonationExpiresAt: expiresAt })
      },
    },
    {
      method: 'POST',
      path: '/end',
      async handler({ auth, request, cookies, kit, getServerSession }) {
        if (getSessionTokenFromRequest(request, auth).source === 'bearer') requireCookieSession(request, auth)
        const restored = await end(auth, kit, request, getServerSession)
        if (!restored) throw new GauError(ErrorCodes.UNAUTHORIZED, 'No active impersonation session.')
        setEndCookies(auth, cookies, restored)
        return json({ message: 'Impersonation ended' })
      },
    },
  ]

  return {
    id: 'impersonation',
    requires: ['roles'],
    routes: mountRoutes ? routes : undefined,
    init({ auth, kit }) {
      if (!(auth as Auth & Partial<RolesApi>).roles)
        throw new GauConfigError('Plugin "impersonation" requires the roles plugin API.')
      // Fails here rather than on the first impersonation without a jwt.secret.
      kit.signer(STASH_TOKEN)
      if (!Number.isInteger(maxTTL) || maxTTL <= 0)
        throw new GauConfigError('Plugin "impersonation" maxTTL must be a positive integer.')
      checkRoles(allowedRoles, 'allowedRoles')
      checkRoles(cannotImpersonate, 'cannotImpersonate')
      return {
        async startImpersonation(adminUserId, targetUserId, options = {}) {
          const adminUser = await auth.adapter.getUser(adminUserId)
          if (!adminUser) throw new GauError(ErrorCodes.USER_NOT_FOUND, `Admin user "${adminUserId}" not found`)
          const { token, stash, maxAge } = await begin(auth, kit, adminUser, targetUserId, options)
          const jar = new Cookies(new Map(), cookiePolicy(auth))
          setStartCookies(auth, jar, { token, stash, maxAge })
          const cookies = jar.toArray()
          return { token, maxAge, cookie: cookies[0]!, originalCookie: cookies[1]!, cookies }
        },
        async endImpersonation(request) {
          const restored = await end(auth, kit, request)
          if (!restored) return null
          const jar = new Cookies(new Map(), cookiePolicy(auth))
          setEndCookies(auth, jar, restored)
          const cookies = jar.toArray()
          return { token: restored.token, cookie: cookies[0]!, clearCookies: [cookies[1]!], cookies }
        },
      }
    },
    session: {
      maxExpiry: claims => claims.impersonationExpiresAt as number | undefined,
      // Delegated access must not become a lasting sign-in method for the target.
      canChangeLogins: claims => !('impersonatedBy' in claims),
      async verify(claims, { auth }) {
        if (!('impersonatedBy' in claims)) return true
        const { sub, impersonatedBy, impersonatorVersion, impersonationExpiresAt } = claims
        if (
          typeof sub !== 'string' ||
          typeof impersonatedBy !== 'string' ||
          typeof impersonatorVersion !== 'number' ||
          typeof impersonationExpiresAt !== 'number'
        )
          return false
        const [operator, target] = await Promise.all([auth.adapter.getUser(impersonatedBy), auth.adapter.getUser(sub)])
        return (
          !!operator &&
          operator.sessionVersion === impersonatorVersion &&
          canImpersonate(auth, operator) &&
          !!target &&
          !isProtected(auth, target)
        )
      },
      toClient: ({ impersonatedBy, impersonationExpiresAt }) => ({
        ...(typeof impersonatedBy === 'string' && { impersonatedBy }),
        ...(typeof impersonationExpiresAt === 'number' && { impersonationExpiresAt }),
      }),
    },
    hooks: {
      onSignOut: ({ auth, cookies }) => cookies.delete(cookieName(auth, 'session-stash'), cookiePolicy(auth, 'private')),
    },
  }
}

function checkRoles(roles: readonly string[] | undefined, option: string): void {
  if (roles !== undefined && (!Array.isArray(roles) || roles.some((role) => typeof role !== 'string')))
    throw new GauConfigError(`Plugin "impersonation" ${option} must be an array of strings.`)
}

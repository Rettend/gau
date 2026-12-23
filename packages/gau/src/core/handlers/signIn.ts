import type { AuthUser, OAuthTokens } from '../../oauth'
import type { Auth, LinkingPolicy } from '../createAuth'
import type { ErrorCode } from '../errors'
import type { BeforeLinkAccountContext, CreateUserFields, SignInMethod } from '../hooks'
import type { Account, AccountWrite, SignInWrite, User } from '../types'
import { authInternals } from '../authInternals'
import { ErrorCodes, GauError } from '../errors'
import { hookDenial, observeAccountWrite, runSignInHook } from '../hooks'

const linkFromExisting = 'Sign in to the existing account and link this provider.'
const unlinkProviderFirst = 'Unlink the current account for this provider before linking another.'

export function normalizeEmail(email: string | null | undefined): string | null {
  return email?.trim().toLowerCase() || null
}

interface SignInFacts {
  profile: Pick<AuthUser, 'id' | 'email' | 'emailVerified'>
  accountOwner: User | null
  /** The user who has the profile's address as their email or email login. */
  emailOwner: User | null
  sessionUser: User | null
  /** Another account for this provider that the user being linked to already has. */
  existingAccount?: Account
  providerId: string
  allowEmailAutoLink: boolean
  policy: Required<LinkingPolicy>
}

type SignInDecision =
  | { kind: 'existing' | 'link', user: User }
  | { kind: 'create' }
  | { kind: 'reject', code: ErrorCode, message?: string }

/** Decide from the verified provider identity and read-only adapter results. */
export function resolveSignIn({
  profile, accountOwner, emailOwner, sessionUser, providerId, existingAccount, allowEmailAutoLink, policy,
}: SignInFacts): SignInDecision {
  const verified = profile.emailVerified === true
  if (sessionUser) {
    if (accountOwner && accountOwner.id !== sessionUser.id)
      return { kind: 'reject', code: ErrorCodes.ACCOUNT_ALREADY_LINKED }
    const currentEmail = normalizeEmail(sessionUser.email)
    if (!policy.allowDifferentEmails && currentEmail && profile.email && currentEmail !== profile.email)
      return { kind: 'reject', code: ErrorCodes.EMAIL_MISMATCH }
    if (verified && (providerId === 'email' || !currentEmail) && emailOwner && emailOwner.id !== sessionUser.id)
      return { kind: 'reject', code: ErrorCodes.EMAIL_ALREADY_EXISTS }
    // One account per provider, so unlinking and token lookup always target the right one.
    if (!accountOwner && existingAccount)
      return { kind: 'reject', code: ErrorCodes.ACCOUNT_ALREADY_LINKED, message: unlinkProviderFirst }
    return { kind: accountOwner ? 'existing' : 'link', user: sessionUser }
  }

  if (accountOwner) {
    if (providerId === 'email' && emailOwner && emailOwner.id !== accountOwner.id)
      return { kind: 'reject', code: ErrorCodes.EMAIL_ALREADY_EXISTS }
    return { kind: 'existing', user: accountOwner }
  }
  if (emailOwner) {
    if (!verified || !allowEmailAutoLink || !policy.byVerifiedEmail || emailOwner.emailVerified !== true || normalizeEmail(emailOwner.email) !== profile.email)
      return { kind: 'reject', code: ErrorCodes.EMAIL_ALREADY_EXISTS, message: linkFromExisting }
    if (existingAccount)
      return { kind: 'reject', code: ErrorCodes.EMAIL_ALREADY_EXISTS, message: 'This email belongs to a user with another account for this provider. Sign in with that account.' }
    return { kind: 'link', user: emailOwner }
  }
  return { kind: 'create' }
}

type SignInContext = Pick<BeforeLinkAccountContext, 'request' | 'providerId' | 'providerUser'> & SignInMethod & {
  sessionUser?: User | null
  allowEmailAutoLink?: boolean
  accountType?: AccountWrite['type']
} & ({ method: 'oauth', accountTokens: OAuthTokens | null } | { method: 'email' })

/** Fields the provider left out keep their stored values. Identity-only flows (null) clear them. */
function accountTokens(tokens: OAuthTokens | null): Partial<Account> {
  const omitted = tokens ? undefined : null
  return {
    accessToken: tokens?.accessToken ?? omitted,
    refreshToken: tokens?.refreshToken ?? omitted,
    // The stored expiry belongs to the stored access token.
    expiresAt: tokens?.expiresAt ?? (tokens?.accessToken ? null : omitted),
    tokenType: tokens?.tokenType ?? omitted,
    scope: tokens?.scope ?? omitted,
    idToken: tokens?.idToken ?? omitted,
  }
}

/** Find what another request took between gau's decision and its write. */
async function conflictError({ adapter }: Auth, userId: string, account: AccountWrite, isNewAccount: boolean, claimEmail: string | null) {
  const { provider, providerAccountId } = account
  if (isNewAccount) {
    if (await adapter.getUserByAccount(provider, providerAccountId))
      return new GauError(ErrorCodes.ACCOUNT_ALREADY_LINKED)
    if ((await adapter.getAccounts(userId)).some(other => other.provider === provider))
      return new GauError(ErrorCodes.ACCOUNT_ALREADY_LINKED, unlinkProviderFirst)
  }
  if (claimEmail) {
    const owners = [await adapter.getUserByEmail(claimEmail), await adapter.getUserByAccount('email', claimEmail)]
    if (owners.some(owner => owner && owner.id !== userId))
      return new GauError(ErrorCodes.EMAIL_ALREADY_EXISTS)
  }
  return null
}

export async function applySignIn(auth: Auth, context: SignInContext): Promise<{ user: User, created: boolean } | { response: Response }> {
  const { adapter } = auth
  const { providerId, providerUser, request, method } = context
  const sessionUser = context.sessionUser ? { ...context.sessionUser } : null
  const profile = { ...providerUser, email: normalizeEmail(providerUser.email) }
  const verifiedEmail = profile.emailVerified === true ? profile.email : null
  const owner = await adapter.getUserByAccount(providerId, profile.id)
  const accountOwner = owner && { ...owner }
  const byEmail = profile.email
    ? await adapter.getUserByEmail(profile.email) ?? await adapter.getUserByAccount('email', profile.email)
    : null
  const emailOwner = byEmail && { ...byEmail }
  const linkTarget = accountOwner ? null : sessionUser ?? emailOwner
  const existingAccount = linkTarget
    ? (await adapter.getAccounts(linkTarget.id)).find(account => account.provider === providerId)
    : undefined
  const decision = resolveSignIn({
    profile, accountOwner, emailOwner, sessionUser, providerId, existingAccount,
    allowEmailAutoLink: context.allowEmailAutoLink !== false, policy: auth.linking,
  })
  if (decision.kind === 'reject')
    throw new GauError(decision.code, decision.message)

  const userId = decision.kind === 'create' ? authInternals(auth).generateUserId() : decision.user.id
  if (auth.hooks.onBeforeSignIn) {
    const action = sessionUser ? 'link' : decision.kind === 'link' ? 'autoLink' : decision.kind === 'existing' ? 'signIn' : 'create'
    const result = await runSignInHook(auth.hooks.onBeforeSignIn, {
      request, providerId, method, action,
      user: decision.kind === 'create' ? null : Object.freeze({ ...decision.user }),
      verifiedEmail,
    })
    const refusal = hookDenial(result, request, auth, 'FORBIDDEN')
    if (refusal) return { response: refusal }
  }
  const common = { request, providerId, providerUser: { ...profile }, userId, isLinking: !!sessionUser }
  const hookContext: BeforeLinkAccountContext = method === 'oauth'
    ? { ...common, method: 'oauth', tokens: context.tokens }
    : { ...common, method: 'email' }
  if (decision.kind !== 'existing') {
    const response = hookDenial(await runSignInHook(auth.hooks.onBeforeLinkAccount, hookContext), request, auth)
    if (response) return { response }
  }

  const account: AccountWrite = {
    provider: providerId,
    providerAccountId: profile.id,
    ...(context.accountType && { type: context.accountType }),
    ...(method === 'oauth' && accountTokens(context.accountTokens)),
  }

  if (decision.kind === 'create') {
    const createContext = { providerId, email: verifiedEmail, profile: { ...profile }, request }
    const extra: CreateUserFields = { ...await runSignInHook(auth.hooks.onCreateUser, createContext) }
    for (const key of ['id', 'email', 'emailVerified', 'sessionVersion'])
      delete extra[key]
    const user = await adapter.createUserWithAccount({
      user: {
        id: userId, name: profile.name || null, email: verifiedEmail, image: profile.avatar,
        emailVerified: !!verifiedEmail, ...extra,
      },
      account,
      claimEmail: verifiedEmail,
    }).catch((cause) => { throw new GauError(ErrorCodes.USER_CREATE_FAILED, { cause }) })
    if (user === 'conflict') {
      // The same first sign-in can run twice at once. onBeforeSignIn approved a new user, so with that hook the later one fails.
      const winner = auth.hooks.onBeforeSignIn ? null : await adapter.getUserByAccount(providerId, profile.id)
      const signedIn = winner && await adapter.commitSignIn({ expected: winner, account, isNewAccount: false, update: {}, claimEmail: null })
      if (signedIn && signedIn !== 'conflict') {
        await observeAccountWrite(auth, { ...hookContext, userId: signedIn.id }, profile.id, 'update')
        return { user: signedIn, created: false }
      }
      throw await conflictError(auth, userId, account, true, verifiedEmail)
        ?? new GauError(ErrorCodes.USER_CREATE_FAILED, { cause: new Error('The user ID or another unique value is already in use.') })
    }
    await observeAccountWrite(auth, hookContext, profile.id, 'link')
    return { user, created: true }
  }

  const { id, email, emailVerified, role, sessionVersion, name, image } = decision.user
  const isNewAccount = decision.kind === 'link'
  const display: SignInWrite['update'] = {}
  if (sessionUser && method === 'oauth') {
    const overwrite = auth.linking.updateUserInfoOnLink
    if (profile.name && profile.name !== name && (overwrite || !name))
      display.name = profile.name
    if (profile.avatar && profile.avatar !== image && (overwrite || !image))
      display.image = profile.avatar
  }
  const verifies = verifiedEmail && (email
    ? !emailVerified && normalizeEmail(email) === verifiedEmail
    : !emailOwner || emailOwner.id === id)
  const expected = { id, email, emailVerified, role, sessionVersion }
  const commit = (promoted: SignInWrite['update'], claimEmail: string | null) => adapter.commitSignIn({
    expected, account, isNewAccount, update: { ...display, ...promoted }, claimEmail,
  }).catch((cause) => { throw new GauError(ErrorCodes.ACCOUNT_LINK_FAILED, { cause }) })

  const claimEmail = method === 'email' ? profile.id : verifies ? verifiedEmail : null
  let user = await commit(verifies ? { emailVerified: true, ...(!email && { email: verifiedEmail }) } : {}, claimEmail)
  // A linked OAuth account still signs in when another request took its address, or already verified it for this user.
  if (user === 'conflict' && !sessionUser && !isNewAccount && method === 'oauth' && claimEmail) {
    const current = await adapter.getUser(id)
    if (current?.emailVerified && normalizeEmail(current.email) === claimEmail)
      Object.assign(expected, { email: current.email, emailVerified: true })
    user = await commit({}, null)
  }
  if (user === 'conflict')
    throw await conflictError(auth, id, account, isNewAccount, claimEmail) ?? new GauError(ErrorCodes.SESSION_INVALID)
  if (isNewAccount || method === 'oauth')
    await observeAccountWrite(auth, hookContext, profile.id, isNewAccount ? 'link' : 'update')
  return { user, created: false }
}

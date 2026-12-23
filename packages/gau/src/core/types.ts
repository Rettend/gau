import type { ProviderIds, SignInProviderIds } from './createAuth'
import type { AnyPlugin, PluginsClaims, PluginsSession, PluginsUser } from './plugins'
import type { VerificationStore } from './verification'

export interface User {
  id: string
  name?: string | null
  email?: string | null
  emailVerified?: boolean | null
  image?: string | null
  role?: string | null
  sessionVersion: number
}

declare const sessionScope: unique symbol

interface BaseSession {
  sub: string
  iat?: number
  exp?: number
}

/** Verified session claims. Additional claims are unknown unless typed by a plugin. */
export interface Session extends BaseSession {
  readonly [sessionScope]?: 'server'
  sessionVersion?: number
  [key: string]: unknown
}

export interface ClientAccount {
  /** Can be a provider that is no longer configured. */
  provider: string
  providerAccountId: string
  canUnlink: boolean
}

/** The user fields sent to the client. Columns added to `User` stay on the server. */
export type ClientUser = Pick<User, 'id' | 'name' | 'email' | 'emailVerified' | 'image' | 'role'>

export interface ClientSession extends BaseSession {
  readonly [sessionScope]?: 'client'
}

/** Client-safe session data. It exists for signed-out visitors too, with `user: null`. */
export type GauSession<TProviders extends string = string, TSession = {}, TUser = {}, TSignIn extends string = TProviders> =
  & (
    | { user: null, session: null, accounts: null }
    | { user: ClientUser & TUser, session: ClientSession & TSession, accounts: ClientAccount[] }
  )
  & {
    /** Providers people can sign in with. Leaves out link-only ones. */
    providers: TSignIn[]
    /** Providers the signed-in user can still link. */
    linkProviders: TProviders[]
  }

/** A signed-in session with linked accounts and their tokens. Never send it to the client. */
export interface GauServerSession<TClaims = {}, TUser = {}> {
  user: User & TUser
  session: Session & TClaims
  accounts: Account[]
}

export type PluginsOf<TAuth> = TAuth extends { readonly plugins: infer P extends readonly AnyPlugin[] } ? P : []
export type ClientSessionOf<TAuth> =
  GauSession<ProviderIds<TAuth>, PluginsSession<PluginsOf<TAuth>>, PluginsUser<PluginsOf<TAuth>>, SignInProviderIds<TAuth>>
export type ServerSessionOf<TAuth> = GauServerSession<PluginsClaims<PluginsOf<TAuth>>, PluginsUser<PluginsOf<TAuth>>>

export interface NewUser extends Omit<User, 'id' | 'sessionVersion'> {
  id?: string
  sessionVersion?: number
}

export interface Account {
  userId: string
  provider: string
  providerAccountId: string
  type?: string // e.g. "oauth"
  accessToken?: string | null
  refreshToken?: string | null
  expiresAt?: number | null // epoch seconds
  idToken?: string | null
  scope?: string | null
  tokenType?: string | null
}

/** The account a sign-in writes. When it updates a stored account, `undefined` keeps a token field and `null` clears it. */
export type AccountWrite = Omit<Account, 'userId'>

export interface UnlinkAccountOptions {
  userId: string
  provider: string
  providerAccountId: string
  /** Configured providers that permit sign-in (not link-only). */
  loginProviders: readonly string[]
}

export type UnlinkAccountResult = 'unlinked' | 'not_found' | 'last_account' | 'last_login'

export interface FirstSignInWrite {
  user: NewUser & { id: string }
  account: AccountWrite
  /** A normalized address that no other user may have as their email or as their `email` account. */
  claimEmail: string | null
}

export interface SignInWrite {
  /** The user as gau read it. All of these fields must still match the stored user. */
  expected: Pick<User, 'id' | 'email' | 'emailVerified' | 'role' | 'sessionVersion'>
  account: AccountWrite
  /** True inserts the account. False updates its tokens, and only if it still belongs to this user. */
  isNewAccount: boolean
  /** User fields to change. Can be empty. */
  update: Partial<Pick<User, 'name' | 'image' | 'email' | 'emailVerified'>>
  /** A normalized address that no other user may have as their email or as their `email` account. */
  claimEmail: string | null
}

/**
 * Stores users, accounts and verification records.
 *
 * Emails are unique after trimming and lowercasing. Accounts are unique by provider and providerAccountId, and by user
 * and provider. Methods described as atomic must also hold when several servers call them at once.
 */
export interface Adapter {
  verification: VerificationStore
  getUser: (id: string) => Promise<User | null>
  /** Look up an email case-insensitively; fail if more than one user matches. */
  getUserByEmail: (email: string) => Promise<User | null>
  getUserByAccount: (provider: string, providerAccountId: string) => Promise<User | null>
  getAccounts: (userId: string) => Promise<Account[]>
  getUserAndAccounts: (userId: string) => Promise<{ user: User, accounts: Account[] } | null>
  /** Atomically insert a user and their first account. If anything is already taken, write nothing and return 'conflict'. */
  createUserWithAccount: (write: FirstSignInWrite) => Promise<User | 'conflict'>
  /**
   * Atomically check `expected`, the account's owner and `claimEmail`, then write the account and the user and return the
   * updated user. If a check fails or the account is taken, write nothing and return 'conflict'.
   */
  commitSignIn: (write: SignInWrite) => Promise<User | 'conflict'>
  /**
   * Atomically delete an account the user owns, unless it's their last one ('last_account') or the last one whose
   * provider is in `loginProviders` ('last_login'). Return 'not_found' if the user doesn't own it.
   * Set emailVerified to false, unless a remaining `email` account has the user's address as its providerAccountId.
   */
  unlinkAccount: (options: UnlinkAccountOptions) => Promise<UnlinkAccountResult>
  /** Atomically replace tokens, only if the owner, identity, access token, refresh token and expiry still match. */
  rotateAccount: (expected: Account, next: Account) => Promise<boolean>
  /** Atomically add 1 to the user's session version, which starts at 0. Return false if the user doesn't exist. */
  incrementSessionVersion: (id: string) => Promise<boolean>

  // gau never calls the methods below. They are for the app.

  /** Generates an ID if `data.id` is missing. Throws if another user has the address as their email or `email` account. */
  createUser: (data: NewUser) => Promise<User>
  /** Ignores sessionVersion. Changing the email clears emailVerified unless it is supplied. Throws like `createUser`. */
  updateUser: (data: Partial<Omit<User, 'sessionVersion'>> & { id: string }) => Promise<User>
  /** Deletes the user's accounts too. */
  deleteUser: (id: string) => Promise<void>
}

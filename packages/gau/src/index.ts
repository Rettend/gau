export { toClientSession, toClientUser } from './core/clientSession'
export { type Cookie, cookieName, type Cookies } from './core/cookies'
export {
  type Auth,
  createAuth,
  type CreateAuthOptions,
  type IssueSessionOptions,
  type IssueSessionResult,
  type LinkingPolicy,
  type ProviderIds,
  type RefreshSessionOptions,
  type RefreshSessionResult,
  type SignInProviderIds,
  type SignJWTOptions,
  type VerifyJWTOptions,
} from './core/createAuth'
export {
  type ErrorCode,
  ErrorCodes,
  type ErrorContext,
  ErrorMessages,
  GauConfigError,
  GauError,
  type GauErrorOptions,
} from './core/errors'
export { createHandler } from './core/handler'
export type { PendingResponse } from './core/handlers/session'
export type {
  AfterLinkAccountContext,
  AuthHooks,
  BeforeLinkAccountContext,
  BeforeSignInContext,
  CreateUserContext,
  CreateUserFields,
  MapExternalProfileContext,
  OAuthExchangeContext,
  OAuthExchangeResult,
  SignInContext,
  SignInMethod,
  SignOutContext,
} from './core/hooks'
export {
  type AnyPlugin,
  composeHooks,
  type GauPlugin,
  type PluginInitContext,
  type PluginKit,
  type PluginRoute,
  type PluginRouteContext,
  type PluginsApi,
  type PluginsClaims,
  type PluginSigner,
  type PluginsSession,
  type PluginsUser,
  type PluginTypes,
} from './core/plugins'
export type { AuthProvider } from './core/providers'
export { type RedirectPolicy, safeRedirect } from './core/redirect'
export { redirect, REFRESHED_TOKEN_HEADER } from './core/response'
export type {
  Account,
  AccountWrite,
  Adapter,
  ClientAccount,
  ClientSession,
  ClientSessionOf,
  ClientUser,
  FirstSignInWrite,
  GauServerSession,
  GauSession,
  NewUser,
  PluginsOf,
  ServerSessionOf,
  Session,
  SignInWrite,
  UnlinkAccountOptions,
  UnlinkAccountResult,
  User,
} from './core/types'
export { getSessionTokenFromRequest, type SessionTokenSource } from './core/utils'
export type { VerificationRecord, VerificationStore } from './core/verification'
export { createWebAuth, type GauWebLocals } from './core/webAuth'

import type { JSX } from '@solidjs/web'
import type { Accessor } from 'solid-js'
import type { ClientSessionOf } from '../../core/types'
import type { ClientAuthControls, FrameworkPluginOptions } from '../shared/clientAuth'
import type { ClientPluginMap, ClientPluginsOf, PluginActionsOf, PluginsRequirement, PluginStateOf } from '../shared/plugins'
import type { AuthClientOptions } from '../vanilla'
import { createContext, createEffect, createMemo, createSignal, untrack, useContext } from 'solid-js'
import { checkFrameworkPluginKey, createClientAuth } from '../shared/clientAuth'
import { createAuthClient } from '../vanilla'
import { onClientReady } from './onClientReady'

export { type ErrorCode, ErrorCodes, GauClientError } from '../shared/errors'

type AuthContextValue<TAuth = unknown, TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>> = ClientAuthControls<TAuth> & {
  session: Accessor<ClientSessionOf<TAuth>>
  isLoading: Accessor<boolean>
  sessionError: Accessor<unknown | null>
} & {
  readonly [K in keyof PluginStateOf<TPlugins>]: Accessor<PluginStateOf<TPlugins>[K]>
} & PluginActionsOf<TPlugins>

const AuthContext = createContext<object | null>(null)

type SessionValue<TAuth = unknown> = ClientSessionOf<TAuth>
type SessionInput<TAuth = unknown> = SessionValue<TAuth> | Accessor<SessionValue<TAuth>>

type AuthProviderProps<TAuth, TPlugins extends ClientPluginMap> = FrameworkPluginOptions<TAuth, TPlugins> & {
  auth?: TAuth
  baseUrl?: string
  scheme?: string
  strategy?: AuthClientOptions['strategy']
  tokenStore?: AuthClientOptions['tokenStore']
  /** Exact origins, besides the auth base URL's, that `fetch` may send the session token to. */
  fetchOrigins?: string[]
  redirectTo?: string
  children?: JSX.Element
  /**
   * Optional session value or server-function-backed accessor for cookie-mode SSR hydration.
   * It remains the initial source until an explicit client refresh or mutation
   * supplies a client-owned session. Token clients restore their session on mount.
   *
   * @example
   * ```tsx
   * const [session] = createSignal(() => getSession(), { deferStream: true })
   * <Loading>
   *   <AuthProvider session={session}>
   *     {props.children}
   *   </AuthProvider>
   * </Loading>
   * ```
   */
  session?: SessionInput<TAuth>
}

export function AuthProvider<const TAuth = unknown, const TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>>(
  props: AuthProviderProps<TAuth, TPlugins>,
): JSX.Element {
  const scheme = untrack(() => props.scheme)
  const baseUrl = untrack(() => props.baseUrl ?? '/api/auth')

  const client =
    untrack(() => props.client) ??
    createAuthClient<TAuth, TPlugins>({
      baseUrl,
      scheme,
      strategy: untrack(() => props.strategy),
      tokenStore: untrack(() => props.tokenStore),
      fetchOrigins: untrack(() => props.fetchOrigins),
      plugins: untrack(() => props.plugins),
    } as AuthClientOptions<TAuth, TPlugins> & PluginsRequirement<TPlugins>)

  const hasExternalSession = () => client.strategy === 'cookie' && props.session !== undefined

  const getExternalSession = (): SessionValue<TAuth> => {
    const external = props.session!
    return typeof external === 'function' ? external() : external
  }

  const [mounted, setMounted] = createSignal(false)
  const [isRefreshing, setIsRefreshing] = createSignal(false)
  const [isReady, setIsReady] = createSignal(false)
  const [sessionError, setSessionError] = createSignal<unknown | null>(client.sessionError)
  const [clientOverride, setClientOverride] = createSignal<SessionValue<TAuth> | null>(null)
  const [clientSession, setClientSession] = createSignal<SessionValue<TAuth> | null>(null)
  const [pluginState, setPluginState] = createSignal<Readonly<Record<string, unknown>>>(client.pluginState)
  createEffect(
    () => (hasExternalSession() ? getExternalSession() : undefined),
    (next) => {
      if (next) {
        client.setSession(next)
        setClientOverride(client.session === next ? null : client.session)
      }
    },
  )

  const setResolvedSession = (next: SessionValue<TAuth>) => {
    if (hasExternalSession()) setClientOverride(next)
    else setClientSession(next)
  }

  const session = createMemo<SessionValue<TAuth>>(() => {
    const override = clientOverride()
    if (override !== null) return override

    if (hasExternalSession()) {
      const ext = getExternalSession()
      return ext
    }

    return clientSession() ?? client.session
  })

  const isLoading = createMemo(() => {
    if (hasExternalSession()) return false
    return !mounted() || !isReady() || (clientSession() === null && isRefreshing())
  })

  const auth = createClientAuth<TAuth, TPlugins>({
    client,
    redirectTo: untrack(() => props.redirectTo),
    refreshOnMount: !untrack(hasExternalSession) && !client.sessionLoaded,
    setSession: setResolvedSession,
    setPluginState: next => setPluginState(() => next),
    onReady: () => {
      setIsReady(true)
    },
    onRefreshing: setIsRefreshing,
    onSessionError: (error) => setSessionError(() => error),
  })

  const contextValue = {
    session,
    isLoading,
    sessionError,
  }
  for (const key of Object.keys(client.pluginActions)) checkFrameworkPluginKey(contextValue, key)
  Object.assign(contextValue, auth.controls)
  for (const key of Object.keys(client.pluginState)) {
    checkFrameworkPluginKey(contextValue, key)
    Object.defineProperty(contextValue, key, {
      enumerable: true,
      value: () => pluginState()[key],
    })
  }

  const provider = <AuthContext value={contextValue}>{props.children}</AuthContext>

  onClientReady(() => {
    if (!untrack(hasExternalSession)) {
      setMounted(true)
      setClientSession(client.session)
    }

    return auth.mount()
  })

  return provider
}

export function useAuth<const TAuth = unknown, const TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>>(): AuthContextValue<TAuth, TPlugins> {
  const auth = useContext(AuthContext)
  if (auth === null) throw new Error('useAuth must be used within an AuthProvider')
  return auth as AuthContextValue<TAuth, TPlugins>
}

export { configureServerFunctions } from './serverFunctions'
export type { ServerFunctionsOptions } from './serverFunctions'

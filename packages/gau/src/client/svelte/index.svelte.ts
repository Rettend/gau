import type { ClientSessionOf } from '../../core/types'
import type { ClientAuthControls, FrameworkPluginOptions } from '../shared/clientAuth'
import type { ClientPluginMap, ClientPluginsOf, PluginActionsOf, PluginsRequirement, PluginStateOf } from '../shared/plugins'
import type { AuthClient, AuthClientOptions } from '../vanilla'
import { BROWSER } from 'esm-env'
import { getContext, onMount, setContext, untrack } from 'svelte'
import { checkFrameworkPluginKey, createClientAuth, createEmptyClientSession } from '../shared/clientAuth'
import { createAuthClient } from '../vanilla'

export { type ErrorCode, ErrorCodes, GauClientError } from '../shared/errors'

type AuthContextValue<TAuth, TPlugins extends ClientPluginMap> = ClientAuthControls<TAuth> & {
  session: ClientSessionOf<TAuth>
  isLoading: boolean
  sessionError: unknown | null
} & Readonly<PluginStateOf<TPlugins>> & PluginActionsOf<TPlugins>

const AUTH_CONTEXT_KEY = Symbol('gau-auth')

type SvelteAuthOptions<TAuth, TPlugins extends ClientPluginMap> = {
  baseUrl?: string
  scheme?: string
  strategy?: AuthClientOptions['strategy']
  tokenStore?: AuthClientOptions['tokenStore']
  /** Exact origins, besides the auth base URL's, that `fetch` may send the session token to. */
  fetchOrigins?: string[]
  redirectTo?: string
  session?: ClientSessionOf<TAuth>
  client?: AuthClient<TAuth, TPlugins>
  plugins?: TPlugins
  replaceUrl?: (url: string) => void | Promise<void>
}

type SvelteAuthController<TAuth = unknown, TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>> =
  AuthContextValue<TAuth, TPlugins> & { setSession: (session: ClientSessionOf<TAuth>) => void }

export function createSvelteAuth<const TAuth = unknown, const TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>>(
  options: SvelteAuthOptions<TAuth, TPlugins> & FrameworkPluginOptions<TAuth, TPlugins>,
): SvelteAuthController<TAuth, TPlugins>
export function createSvelteAuth<const TAuth = unknown, const TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>>(
  ...args: {} extends TPlugins ? [options?: undefined] : [options: never]
): SvelteAuthController<TAuth, TPlugins>
export function createSvelteAuth<const TAuth = unknown, const TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>>({
  baseUrl = '/api/auth',
  scheme,
  strategy,
  tokenStore,
  fetchOrigins,
  redirectTo: defaultRedirectTo,
  session: initialSession,
  client: suppliedClient,
  plugins,
  replaceUrl,
}: SvelteAuthOptions<TAuth, TPlugins> = {}): SvelteAuthController<TAuth, TPlugins> {
  const client =
    suppliedClient ??
    createAuthClient<TAuth, TPlugins>({
      baseUrl,
      scheme,
      strategy,
      tokenStore,
      fetchOrigins,
      session: initialSession,
      plugins,
    } as AuthClientOptions<TAuth, TPlugins> & PluginsRequirement<TPlugins>)
  // A supplied client can outlive a request on the server, so it is left alone there.
  const hydrated = client.strategy === 'cookie' ? initialSession : undefined
  if (BROWSER && suppliedClient && hydrated) client.setSession(hydrated)

  let session = $state.raw(BROWSER ? client.session : hydrated ?? createEmptyClientSession() as ClientSessionOf<TAuth>)
  let isLoading = $state(BROWSER ? !client.sessionLoaded : !hydrated)
  let sessionError = $state<unknown | null>(BROWSER ? client.sessionError : null)
  let pluginState = $state.raw(client.pluginState)

  const auth = createClientAuth<TAuth, TPlugins>({
    client,
    redirectTo: defaultRedirectTo,
    setSession: (next) => {
      session = next
    },
    setPluginState: (next) => {
      pluginState = next
    },
    onReady: () => {
      isLoading = false
    },
    refreshOnMount: !client.sessionLoaded,
    onSessionError: (error) => {
      sessionError = error
    },
    replaceUrl,
  })

  onMount(() => {
    session = client.session
    return auth.mount()
  })

  const contextValue = {
    get session() {
      return session
    },
    get isLoading() {
      return isLoading
    },
    get sessionError() {
      return sessionError
    },
  }
  const controller = {
    setSession(next: ClientSessionOf<TAuth>) {
      if (client.strategy === 'token') return
      untrack(() => client.setSession(next))
      session = client.session
    },
  }

  for (const key of Object.keys(client.pluginActions)) checkFrameworkPluginKey(contextValue, key)
  Object.assign(contextValue, auth.controls)
  for (const key of Object.keys(client.pluginState)) {
    checkFrameworkPluginKey(contextValue, key)
    Object.defineProperty(contextValue, key, {
      enumerable: true,
      get: () => pluginState[key as keyof typeof pluginState],
    })
  }
  setContext(AUTH_CONTEXT_KEY, contextValue)
  return Object.assign(contextValue, controller) as SvelteAuthController<TAuth, TPlugins>
}

export function useAuth<const TAuth = unknown, const TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>>(): AuthContextValue<TAuth, TPlugins> {
  const context = getContext<AuthContextValue<TAuth, TPlugins>>(AUTH_CONTEXT_KEY)
  if (!context) throw new Error('useAuth must be used within an AuthProvider')

  return context
}

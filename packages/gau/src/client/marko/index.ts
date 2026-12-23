import type { ClientSessionOf } from '../../core/types'
import type { AuthClientOptions } from '../vanilla'
import type { ClientAuthControls, FrameworkPluginOptions } from '../shared/clientAuth'
import type { ClientPluginMap, ClientPluginsOf, PluginActionsOf, PluginsRequirement, PluginStateOf } from '../shared/plugins'
import { createAuthClient } from '../vanilla'
import { checkFrameworkPluginKey, createClientAuth, createEmptyClientSession } from '../shared/clientAuth'

export { createEmptyClientSession }
export { type ErrorCode, ErrorCodes, GauClientError } from '../shared/errors'

export type MarkoAuthValue<TAuth = unknown, TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>> = ClientAuthControls<TAuth> & {
  session: ClientSessionOf<TAuth>
  isLoading: boolean
  sessionError: unknown | null
  readonly pluginState: Readonly<PluginStateOf<TPlugins>>
} & PluginActionsOf<TPlugins>

/** Create inside a browser lifecycle. Pass the result explicitly to child tags. */
export function createMarkoAuth<const TAuth = unknown, const TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>>(options: {
  session?: ClientSessionOf<TAuth>
  baseUrl?: string
  /** The app's deep-link scheme for Tauri sign-in, such as `myapp`. */
  scheme?: string
  strategy?: AuthClientOptions['strategy']
  tokenStore?: AuthClientOptions['tokenStore']
  /** Exact origins, besides the auth base URL's, that `fetch` may send the session token to. */
  fetchOrigins?: string[]
  onSession: (session: ClientSessionOf<TAuth>) => void
  onPluginState?: (state: Readonly<PluginStateOf<TPlugins>>) => void
  onLoading?: (loading: boolean) => void
  onSessionError?: (error: unknown | null) => void
} & FrameworkPluginOptions<TAuth, TPlugins>) {
  const client =
    options.client ?? createAuthClient<TAuth, TPlugins>({
      strategy: options.strategy, tokenStore: options.tokenStore,
      baseUrl: options.baseUrl ?? '/api/auth', scheme: options.scheme, fetchOrigins: options.fetchOrigins, session: options.session, plugins: options.plugins,
    } as AuthClientOptions<TAuth, TPlugins> & PluginsRequirement<TPlugins>)
  if (options.client && options.session) client.setSession(options.session)
  const auth = createClientAuth<TAuth, TPlugins>({
    client,
    setSession: options.onSession,
    setPluginState: options.onPluginState,
    refreshOnMount: !client.sessionLoaded,
    onReady: () => options.onLoading?.(false),
    onRefreshing: options.onLoading,
    onSessionError: options.onSessionError,
  })
  options.onSession(client.session)
  // A tag update can pass the same server session again, which must not undo a later sign-out.
  let applied = options.session
  const controller = {
    setSession: (session: ClientSessionOf<TAuth>) => {
      if (session !== applied) client.setSession(applied = session)
    },
    dispose: () => dispose(),
    get sessionError() { return client.sessionError },
    get pluginState() { return client.pluginState },
    pluginActions: client.pluginActions,
  }
  for (const key of Object.keys(client.pluginActions)) checkFrameworkPluginKey(controller, key)
  const dispose = auth.mount()
  return Object.assign(controller, auth.controls)
}

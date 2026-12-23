import type { ClientSessionOf, GauSession } from '../../core/types'
import type { ProviderIds } from '../../core/createAuth'
import type { AuthAction, EmailOptions, SignInAction } from './email'
import type { ClientPluginMap, PluginActionsOf, PluginStateOf, PluginsRequirement } from './plugins'
import type { AuthClient, SignOutOptions } from '../vanilla'
import { isTauri } from '../../runtimes/tauri'

const EMPTY_CLIENT_SESSION = {
  user: null,
  session: null,
  accounts: null,
} as const

type Session<TAuth = unknown> = ClientSessionOf<TAuth>

export type FrameworkPluginOptions<TAuth, TPlugins extends ClientPluginMap> =
  | { client: AuthClient<TAuth, TPlugins>, plugins?: never }
  | ({ client?: undefined, plugins?: TPlugins } & PluginsRequirement<TPlugins>)

export interface ClientAuthControls<TAuth = unknown> {
  signIn: SignInAction<TAuth>
  linkAccount: AuthAction<TAuth, string>
  unlinkAccount: (provider: ProviderIds<TAuth> | (string & {})) => Promise<void>
  signOut: (options?: SignOutOptions) => Promise<void>
  refresh: () => Promise<void>
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
}

interface ClientAuthOptions<TAuth, TPlugins extends ClientPluginMap> {
  client: AuthClient<TAuth, TPlugins>
  redirectTo?: string
  /** Skip the fallback session request during mount when hydration supplied the initial session. */
  refreshOnMount?: boolean
  setSession: (session: Session<TAuth>) => void
  setPluginState?: (state: Readonly<PluginStateOf<TPlugins>>) => void
  onReady?: () => void
  onRefreshing?: (refreshing: boolean) => void
  onSessionError?: (error: unknown | null) => void
  replaceUrl?: (url: string) => void | Promise<void>
}

export function createEmptyClientSession<TProviders extends string = string>(): GauSession<TProviders> {
  return { ...EMPTY_CLIENT_SESSION, providers: [], linkProviders: [] }
}

function isBrowser() {
  return typeof window !== 'undefined'
}

export function createClientAuth<const TAuth = unknown, TPlugins extends ClientPluginMap = {}>({
  client,
  redirectTo: defaultRedirectTo,
  refreshOnMount = true,
  setSession,
  setPluginState,
  onReady,
  onRefreshing,
  onSessionError,
  replaceUrl,
}: ClientAuthOptions<TAuth, TPlugins>): {
  mount: () => () => void
  controls: ClientAuthControls<TAuth> & PluginActionsOf<TPlugins>
} {
  let lastPluginState: Readonly<PluginStateOf<TPlugins>> | undefined
  const publishPluginState = (state: Readonly<PluginStateOf<TPlugins>>) => {
    if (state === lastPluginState) return
    lastPluginState = state
    setPluginState?.(state)
  }
  // Publish only from mount(). Frameworks start with client.pluginState, and Solid 2 refuses
  // signal writes during component setup.

  function resolveRedirectTo(type: 'signIn' | 'linkAccount', redirectTo?: string) {
    let next = redirectTo ?? defaultRedirectTo
    if (!next && isBrowser() && !isTauri()) next = type === 'signIn' ? window.location.origin : window.location.href
    return next
  }

  async function refreshWhileMounted(isMounted: () => boolean) {
    if (isMounted()) onRefreshing?.(true)
    try {
      if (isBrowser()) await client.refreshSession()
    } finally {
      if (isMounted()) onRefreshing?.(false)
    }
  }

  function action(type: 'signIn' | 'linkAccount') {
    return async (provider: string, options: EmailOptions | { redirectTo?: string; navigate?: boolean } = {}) => {
      const run = (provider: string, options: unknown): Promise<any> => (client as any)[type](provider, options)
      if (provider === 'email') return run(provider, options)
      const { redirectTo, navigate } = options as { redirectTo?: string; navigate?: boolean }
      return run(provider, { redirectTo: resolveRedirectTo(type, redirectTo), navigate })
    }
  }

  function mount(): () => void {
    if (!isBrowser()) return () => {}

    let disposed = false
    let cleanup: (() => void) | undefined
    const isMounted = () => !disposed
    const unsubscribe = client.onSessionChange((session) => {
      if (isMounted()) setSession(session)
    })
    onSessionError?.(client.sessionError)
    const unsubscribeError = client.onSessionError((error) => {
      if (isMounted()) onSessionError?.(error)
    })
    const unsubscribePlugins = client.onPluginStateChange(publishPluginState)
    publishPluginState(client.pluginState)

    const reportError = (message: string, error: unknown) => {
      if (isMounted() && client.sessionError !== error) onSessionError?.(error)
      console.error(message, error)
    }

    const initialize = async () => {
      try {
        const handled = await client.handleRedirectCallback(
          replaceUrl &&
            (async (url) => {
              if (isMounted()) await replaceUrl(url)
            }),
        )
        if (!handled && (refreshOnMount || client.strategy === 'token' || isTauri())) await refreshWhileMounted(isMounted)
      } finally {
        if (isMounted()) onReady?.()
      }
    }

    void initialize().catch((error) => reportError('Failed to initialize auth client', error))

    if (isTauri()) {
      const initializeTauri = async () => {
        const unlisten = await client.startTauriBridge()
        if (!isMounted()) unlisten?.()
        else cleanup = unlisten ?? undefined
      }
      void initializeTauri().catch((error) => reportError('Failed to start Tauri auth bridge', error))
    }

    return () => {
      disposed = true
      cleanup?.()
      cleanup = undefined
      unsubscribe()
      unsubscribeError()
      unsubscribePlugins()
    }
  }

  const controls: ClientAuthControls<TAuth> = {
    signIn: action('signIn') as SignInAction<TAuth>,
    linkAccount: action('linkAccount') as AuthAction<TAuth, string>,
    unlinkAccount: client.unlinkAccount,
    signOut: client.signOut,
    refresh: () => refreshWhileMounted(() => true),
    fetch: client.fetch,
  }

  for (const key of Object.keys(client.pluginActions))
    checkFrameworkPluginKey(controls, key)
  return { mount, controls: Object.assign(controls, client.pluginActions) as typeof controls & PluginActionsOf<TPlugins> }
}

export function checkFrameworkPluginKey(value: object, key: string) {
  if (key in value)
    throw new Error(`Client plugin adds "${key}", which already exists on the auth framework wrapper.`)
}

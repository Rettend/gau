import type { ClientSessionOf } from '../../core/types'
import type { ProviderIds } from '../../core/createAuth'
import type { SessionStrategy, TokenStore } from '../token'
import type { AuthAction, EmailOptions, SignInAction } from '../shared/email'
import type { ClientPluginMap, ClientPluginsOf, PluginActionsOf, PluginsRequirement, PluginStateOf } from '../shared/plugins'
import { clearTauriLink, clearTauriSignIn, handleTauriDeepLink, linkAccountWithTauri, setupTauriListener, signInWithTauri } from '../../runtimes/tauri/flows'
import { isTauri } from '../../runtimes/tauri/index'
import { createEmptyClientSession } from '../shared/clientAuth'
import { createEmailFlow } from '../shared/email'
import { callbackError, ErrorCodes, GauClientError } from '../shared/errors'
import { browserCallback, createBrowserOAuthFlow, createPendingLink } from '../shared/oauth'
import { canonicalBaseUrl, createTrustedOrigins, isTrustedRefreshResponse, isTrustedRequest, resolveRequestInput } from '../shared/origins'
import { notifyListeners, setupClientPlugins } from '../shared/plugins'
import { isRecord, readAuthJson, requestAuth, runAuthAction } from '../shared/request'
import { isRejectedSession, requestSession } from '../shared/session'
import { bumpSessionGeneration, clearSessionToken, getSessionToken, getSessionGeneration, generatePKCE, handleRefreshedToken, moveV1SessionToken, recordSessionUser, REFRESHED_TOKEN_HEADER, SESSION_GENERATION_KEY, SESSION_USER_KEY, sessionScope, sessionTokenKey, storeSessionToken } from '../token'

export {
  type SessionStrategy,
  type TokenStore,
  clearSessionToken,
  getSessionToken,
  REFRESHED_TOKEN_HEADER,
  storeSessionToken,
} from '../token'
export type {
  EmailStartOptions,
  EmailVerifyOptions,
  EmailChallengeResult,
  EmailAuthenticatedResult,
} from '../shared/email'
export { type ErrorCode, ErrorCodes, GauClientError } from '../shared/errors'
export type {
  ClientPluginHost,
  ClientPluginInstance,
  ClientPluginMap,
  ClientPluginsOf,
  GauClientPlugin,
  PluginActionsOf,
  PluginStateOf,
} from '../shared/plugins'

export interface AuthClientOptions<TAuth = unknown, TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>> {
  baseUrl: string
  /** The app's deep-link scheme, such as `myapp`. Tauri sign-in and linking return to `<scheme>://oauth/callback`. */
  scheme?: string
  /** Initial server session for cookie clients. */
  session?: ClientSessionOf<TAuth>
  /** Browser clients default to cookies. Tauri clients default to a bearer token. */
  strategy?: SessionStrategy
  /** Synchronous storage for scoped bearer tokens. Defaults to localStorage. */
  tokenStore?: TokenStore
  /**
   * Exact origins, besides the auth base URL's origin, that `client.fetch` may send the session token to,
   * such as `https://api.example.com`. Requests to any other origin are sent without the token.
   */
  fetchOrigins?: string[]
  plugins?: TPlugins
}

type SessionListener<TAuth> = (session: ClientSessionOf<TAuth>) => void

export interface SignOutOptions {
  everywhere?: boolean
}

type CoreAuthClient<TAuth> = {
  readonly baseUrl: string
  readonly strategy: SessionStrategy
  readonly tokenStore?: TokenStore
  readonly fetchOrigins?: readonly string[]
  /** Apply fresh server data after navigation in cookie mode. Token clients ignore it. */
  setSession: (session: ClientSessionOf<TAuth>) => void
  readonly session: ClientSessionOf<TAuth>
  readonly sessionError: unknown | null
  readonly sessionLoaded: boolean
  onSessionError: (listener: (error: unknown | null) => void) => () => void
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  refreshSession: () => Promise<ClientSessionOf<TAuth>>
  applySessionToken: (token: string) => Promise<void>
  handleRedirectCallback: (replaceUrl?: (url: string) => void | Promise<void>) => Promise<boolean>
  onSessionChange: (listener: SessionListener<TAuth>) => () => void
  signIn: SignInAction<TAuth>
  linkAccount: AuthAction<TAuth, string>
  unlinkAccount: (provider: ProviderIds<TAuth> | (string & {})) => Promise<void>
  signOut: (options?: SignOutOptions) => Promise<void>
  startTauriBridge: () => Promise<(() => void) | void>
}

export type AuthClient<TAuth = unknown, TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>> =
  CoreAuthClient<TAuth> & Readonly<PluginStateOf<TPlugins>> & PluginActionsOf<TPlugins> & {
    readonly pluginState: Readonly<PluginStateOf<TPlugins>>
    onPluginStateChange: (listener: (state: Readonly<PluginStateOf<TPlugins>>) => void) => () => void
    readonly pluginActions: PluginActionsOf<TPlugins>
  }

function buildQuery(params: Record<string, unknown>): string {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v != null && v !== '') q.set(k, String(v))
  }
  const s = q.toString()
  return s ? `?${s}` : ''
}

// A server that refreshes on every response could otherwise keep a session read looping.
const SESSION_READ_ATTEMPTS = 3

export function createAuthClient<const TAuth = unknown, const TPlugins extends ClientPluginMap = ClientPluginsOf<TAuth>>({
  baseUrl: configuredBase,
  scheme,
  session,
  strategy = isTauri() ? 'token' : 'cookie',
  tokenStore,
  fetchOrigins,
  plugins,
}: AuthClientOptions<TAuth, TPlugins> & PluginsRequirement<TPlugins>): AuthClient<TAuth, TPlugins> {
  const baseUrl = canonicalBaseUrl(configuredBase)
  const scope = sessionScope(baseUrl, strategy)
  const tokenMode = strategy === 'token'
  const credentials: RequestCredentials = tokenMode ? 'omit' : 'include'
  const trustedOrigins = createTrustedOrigins(baseUrl, fetchOrigins)
  const emailFlow = createEmailFlow(scope)
  const oauthFlow = createBrowserOAuthFlow(baseUrl, scope)
  const pendingLink = createPendingLink(scope)
  const generation = () => getSessionGeneration(scope)
  const tokenKey = tokenMode ? sessionTokenKey(baseUrl) : null
  if (tokenMode) moveV1SessionToken(baseUrl, tokenStore)
  const getToken = () => tokenMode ? getSessionToken(baseUrl, tokenStore) : null
  const initialSession = tokenMode ? undefined : session
  let sessionLoaded = initialSession !== undefined
  let unannounced = sessionLoaded
  let currentSession: ClientSessionOf<TAuth> = initialSession ?? emptySession()
  let revision = 0
  // Session reads must not cancel an in-flight OAuth exchange.
  let authRevision = 0
  let currentSessionError: unknown | null = null
  let bridgeError: unknown | null = null
  const listeners = new Set<SessionListener<TAuth>>()
  const errorListeners = new Set<(error: unknown | null) => void>()

  function reportSessionError(error: unknown | null) {
    currentSessionError = error ?? bridgeError
    notifyListeners(errorListeners, (listener) => listener(currentSessionError))
  }

  function requestCredentials(token: string | null): RequestInit {
    return {
      credentials: token ? 'omit' : credentials,
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    }
  }

  function emptySession() {
    return createEmptyClientSession<ProviderIds<TAuth>>() as ClientSessionOf<TAuth>
  }

  function setCurrentSession(next: ClientSessionOf<TAuth>) {
    const previous = currentSession
    currentSession = next
    pluginHooks.onSessionChange(next, previous)
    reportSessionError(null)
    notifyListeners(listeners, (listener) => listener(currentSession))
  }

  /** Reads the session and stores a token refreshed by the server. Returns the token now in use. */
  async function readSession(url: string, init: RequestInit, token: string | null, guestOnly = false, saveRefresh = true) {
    const { session, response } = await requestSession<ProviderIds<TAuth>>(url, init, guestOnly)
    const refreshed = response.headers.get(REFRESHED_TOKEN_HEADER)
    if (saveRefresh && token && refreshed && getToken() === token && isTrustedRefreshResponse(response, trustedOrigins)) {
      storeSessionToken(refreshed, baseUrl, tokenStore)
      token = refreshed
    }
    return { session: session as ClientSessionOf<TAuth>, token }
  }

  function refreshSession(): Promise<ClientSessionOf<TAuth>> {
    return loadSession(true)
  }

  /** Reads the session. Only reads this tab started announce the user to other tabs, so tabs never answer each other. */
  async function loadSession(announce: boolean): Promise<ClientSessionOf<TAuth>> {
    const started = ++revision
    const url = `${baseUrl}/session`
    const isCurrent = () => started === revision
    try {
      for (let attempt = 1; ; attempt++) {
        let token = getToken()
        const replaced = () => attempt < SESSION_READ_ATTEMPTS && getToken() !== token
        let rejected = false
        let next: ClientSessionOf<TAuth>
        try {
          const read = await readSession(url, requestCredentials(token), token, false, announce)
          next = read.session
          token = read.token
        } catch (error) {
          if (!isCurrent() && isRejectedSession(error)) return currentSession
          if (error instanceof GauClientError && error.code === ErrorCodes.TOKEN_STORAGE_FAILED) throw error
          if (isCurrent() && replaced()) continue
          if (!isRejectedSession(error)) throw error
          rejected = true
          next = (await readSession(url, { credentials: 'omit' }, null, true)).session
        }
        if (!isCurrent()) return currentSession
        if (replaced()) continue
        // An expired token must not cancel an in-flight sign-in.
        if (rejected && token && getToken() === token) clearSessionToken(baseUrl, tokenStore)
        sessionLoaded = true
        setCurrentSession(next)
        if (announce) recordSessionUser(scope, next.user?.id)
        return next
      }
    } catch (error) {
      if (isCurrent()) reportSessionError(error)
      throw error
    }
  }

  /** After a change the server accepted, a failed read lands on `sessionError` instead of failing the action. */
  async function reloadSession() {
    try {
      await refreshSession()
    } catch (error) {
      if (error instanceof GauClientError && error.code === ErrorCodes.TOKEN_STORAGE_FAILED) throw error
    }
  }

  function saveToken(token: string) {
    if (!tokenMode || !token) throw new GauClientError(ErrorCodes.INVALID_REQUEST)
    try {
      storeSessionToken(token, baseUrl, tokenStore)
    } catch (error) {
      reportSessionError(error)
      throw error
    }
    authRevision++
    bumpSessionGeneration(scope)
  }

  async function applySessionToken(token: string): Promise<void> {
    saveToken(token)
    await refreshSession()
  }

  let stopStorageSync: (() => void) | undefined

  // Other tabs and windows share the stored token and record the user they see, so follow their sign-ins and sign-outs while someone listens.
  function syncWithOtherTabs() {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    // A server-rendered session was never read here, so other tabs have not heard of it.
    if (unannounced) {
      unannounced = false
      recordSessionUser(scope, currentSession.user?.id)
    }
    let syncing: Promise<unknown> | undefined
    const load = () => {
      const loading = loadSession(false).catch(() => {})
      syncing = loading
      void loading.then(() => {
        if (syncing === loading) syncing = undefined
      })
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === tokenKey || event.key === `${SESSION_GENERATION_KEY}:${scope}`) return load()
      if (event.key !== `${SESSION_USER_KEY}:${scope}`) return
      // A read already following another key may show the new user, so wait for it before reading again.
      const follow = () => {
        if (event.newValue !== (currentSession.user?.id ?? null)) load()
      }
      if (syncing) void syncing.then(follow)
      else follow()
    }
    window.addEventListener('storage', onStorage)
    stopStorageSync = () => window.removeEventListener('storage', onStorage)
  }

  function onSessionChange(listener: SessionListener<TAuth>): () => void {
    listeners.add(listener)
    if (listeners.size === 1) syncWithOtherTabs()
    return () => {
      if (listeners.delete(listener) && !listeners.size) {
        stopStorageSync?.()
        stopStorageSync = undefined
      }
    }
  }

  let redirect: Promise<boolean> | undefined

  function handleRedirectCallback(replaceUrl?: (url: string) => void | Promise<void>): Promise<boolean> {
    // A second call while the first is exchanging must not exchange the same code again.
    redirect ??= finishRedirect(replaceUrl).finally(() => {
      redirect = undefined
    })
    return redirect
  }

  async function finishRedirect(replaceUrl?: (url: string) => void | Promise<void>): Promise<boolean> {
    if (typeof window === 'undefined' || (tokenMode && isTauri())) return false
    const search = new URLSearchParams(window.location.search)
    // Only claim callback parameters for attempts started in this tab.
    const pending = tokenMode && oauthFlow.pending()
    const link = pendingLink.get()
    const linked = link && search.get('linked') === link ? link : null
    const code = pending && !linked ? search.get('code') : null
    const failure = (pending || link) && !code && !linked ? search.get('error') : null
    if (!code && !failure && !linked && window.location.hash !== '#_=_') return false

    const clean = async () => {
      const url = code ? urlWithout('code', code) : failure ? urlWithout('error', failure)
        : linked ? urlWithout('linked', linked) : window.location.pathname + window.location.search
      if (url === null) return
      if (replaceUrl) await replaceUrl(url)
      else window.history.replaceState(window.history.state, '', url)
    }

    const before = authRevision
    // A code stays in the URL until the exchange ends, so a reload can retry it after a network failure.
    if (!code) {
      try {
        await clean()
      } catch (error) {
        if (before === authRevision) reportSessionError(error)
        throw error
      }
      if (!(failure || linked) || before !== authRevision) return false
      if (linked) {
        pendingLink.clear()
        await reloadSession()
        return true
      }
    }
    revision++
    const started = ++authRevision
    try {
      if (failure) {
        oauthFlow.clear()
        pendingLink.clear()
        throw callbackError(failure)
      }
      const completed = await oauthFlow.complete(code!)
      if (started !== authRevision || completed.generation !== generation()) {
        await clean()
        return false
      }
      saveToken(completed.token)
      try {
        await clean()
      } finally {
        await refreshSession()
      }
    } catch (error) {
      if (code && !oauthFlow.pending()) await clean().catch(() => {})
      if (started === authRevision) {
        // A stored session is still valid when the sign-in fails.
        await refreshSession().catch(() => {})
        if (started === authRevision) reportSessionError(error)
      }
      throw error
    }
    return true
  }

  /** The current URL without the parameter, or `null` when it no longer holds that value. */
  function urlWithout(name: string, value: string): string | null {
    const { pathname, search, hash } = window.location
    const params = new URLSearchParams(search)
    if (params.get(name) !== value) return null
    params.delete(name)
    return pathname + (params.size ? `?${params}` : '') + hash
  }

  /** Forgets an unfinished sign-in, with any code a failed exchange left in the URL. */
  function discardSignIn() {
    if (oauthFlow.pending()) {
      const code = new URLSearchParams(window.location.search).get('code')
      const url = code ? urlWithout('code', code) : null
      if (url !== null) window.history.replaceState(window.history.state, '', url)
    }
    oauthFlow.clear()
  }

  function providerUrl(
    path: string,
    params: { redirectTo?: string; redirect?: 'false' } | undefined,
  ): string {
    return `${baseUrl}/${path}${buildQuery({ redirectTo: params?.redirectTo, redirect: params?.redirect })}`
  }

  async function emailAction(options: EmailOptions, linking: boolean) {
    const started = generation()
    const before = authRevision
    const checkAttempt = () => {
      if (before !== authRevision || started !== generation()) throw new GauClientError(ErrorCodes.INVALID_PROOF)
    }
    const starting = typeof options.email === 'string'
    if (starting && !linking) pluginHooks.onSignIn('email')
    const proof = starting ? await emailFlow.start() : undefined
    checkAttempt()
    const request = requestCredentials(linking ? getToken() : null)
    const response = await requestAuth(`${baseUrl}/${linking ? 'link/' : ''}email`, {
      method: 'POST',
      ...request,
      headers: { 'Content-Type': 'application/json', ...(request.headers as Record<string, string> | undefined) },
      body: JSON.stringify(
        starting
          ? {
              ...options,
              clientChallenge: proof!.clientChallenge,
              session: strategy,
            }
          : { ...options, verifier: emailFlow.get(options.challengeId!, started, linking) },
      ),
    })
    const result = await readAuthJson(response)
    checkAttempt()
    if (!isRecord(result))
      throw new GauClientError(ErrorCodes.INVALID_RESPONSE, response.status)
    if (starting) {
      if (result.status !== 'verification-required' || typeof result.challengeId !== 'string'
        || typeof result.expiresAt !== 'number' || typeof result.retryAfter !== 'number')
        throw new GauClientError(ErrorCodes.INVALID_RESPONSE, response.status)
      emailFlow.save(result.challengeId, { verifier: proof!.verifier, generation: started, linking }, result.expiresAt)
      return {
        status: result.status, challengeId: result.challengeId, expiresAt: result.expiresAt, retryAfter: result.retryAfter,
      }
    } else {
      const needsToken = tokenMode && !linking
      if (result.status !== 'authenticated' || (needsToken ? typeof result.token !== 'string' || !result.token : result.token !== undefined))
        throw new GauClientError(ErrorCodes.INVALID_RESPONSE, response.status)
      emailFlow.clear(options.challengeId!)
      if (typeof result.token === 'string') saveToken(result.token)
      else if (!linking) {
        authRevision++
        bumpSessionGeneration(scope)
      }
      await reloadSession()
      return { status: result.status }
    }
  }

  type ProviderOptions = { redirectTo?: string; navigate?: boolean }

  function action(linking: boolean) {
    return (provider: string, options?: EmailOptions | ProviderOptions) => runAuthAction(async () => {
      if (provider === 'email') {
        if (!options || !('email' in options || 'challengeId' in options))
          throw new GauClientError(ErrorCodes.INVALID_REQUEST, undefined,
            linking
              ? 'Linking email requires an email address or a verification code.'
              : 'Email sign-in requires an email address or a verification code.',
          )
        return emailAction(options, linking)
      }
      return (linking ? oauthLinkAccount : oauthSignIn)(provider as ProviderIds<TAuth>, options as ProviderOptions)
    })
  }

  const signIn = action(false) as SignInAction<TAuth>
  const linkAccount = action(true) as AuthAction<TAuth, string>

  async function oauthSignIn(provider: ProviderIds<TAuth>, options?: ProviderOptions): Promise<string> {
    pluginHooks.onSignIn(provider)
    if (tokenMode && isTauri()) {
      const url = await signInWithTauri(provider, baseUrl, scheme, options?.redirectTo, { navigate: options?.navigate })
      if (url === undefined) throw new GauClientError(ErrorCodes.CLIENT_FLOW_FAILED)
      return url
    }

    const browser = typeof window !== 'undefined'
    if (tokenMode && browser) discardSignIn()
    const url = tokenMode && browser
      ? await oauthFlow.authorize(provider, options)
      : providerUrl(provider, options)
    if (browser && options?.navigate !== false) window.location.href = url
    return url
  }

  async function oauthLinkAccount(provider: ProviderIds<TAuth>, options?: ProviderOptions): Promise<string> {
    if (tokenMode && isTauri()) {
      const url = await linkAccountWithTauri<TAuth>(provider, baseUrl, scheme, options?.redirectTo, {
        navigate: options?.navigate, tokenStore,
      })
      if (url === undefined) throw new GauClientError(ErrorCodes.CLIENT_FLOW_FAILED)
      return url
    }

    const browser = typeof window !== 'undefined'
    const token = getToken()
    const started = generation()
    const before = authRevision
    if (browser) pendingLink.clear()
    let linkUrl = providerUrl(`link/${provider}`, { ...options, redirect: 'false' })
    if (tokenMode && browser) {
      if (!token) throw new GauClientError(ErrorCodes.UNAUTHORIZED)
      // Links return linked=<provider>, never a code. Do not retain a sign-in verifier.
      const url = new URL(linkUrl)
      url.searchParams.set('redirectTo', browserCallback(options?.redirectTo ?? window.location.href))
      url.searchParams.set('code_challenge', (await generatePKCE()).codeChallenge)
      linkUrl = url.href
    }
    const current = () => before === authRevision && started === generation() && token === getToken()
    if (!current()) throw new GauClientError(ErrorCodes.INVALID_PROOF)
    const res = await requestAuth(linkUrl, requestCredentials(token))
    const data = await readAuthJson(res)
    if (!isRecord(data) || typeof data.url !== 'string' || !URL.canParse(data.url) || !['https:', 'http:'].includes(new URL(data.url).protocol))
      throw new GauClientError(ErrorCodes.INVALID_RESPONSE, res.status)
    if (!current()) throw new GauClientError(ErrorCodes.INVALID_PROOF)
    if (browser) {
      pendingLink.start(provider)
      try {
        if (options?.navigate !== false) window.location.href = data.url
      } catch (error) {
        pendingLink.clear()
        throw error
      }
    }
    return data.url
  }

  function unlinkAccount(provider: string): Promise<void> {
    return runAuthAction(async () => {
      const token = getToken()
      await requestAuth(`${baseUrl}/unlink/${provider}`, { method: 'POST', ...requestCredentials(token) })
      await reloadSession()
    })
  }

  async function signOut({ everywhere = false }: SignOutOptions = {}): Promise<void> {
    revision++
    const started = ++authRevision
    bumpSessionGeneration(scope)
    discardSignIn()
    pendingLink.clear()
    if (tokenMode) {
      clearTauriSignIn(baseUrl)
      clearTauriLink(baseUrl)
    }
    let token: string | null = null
    let storageError: unknown
    try {
      token = getToken()
      if (tokenMode) clearSessionToken(baseUrl, tokenStore)
    } catch (error) {
      storageError = error
    }
    setCurrentSession({ ...emptySession(), providers: currentSession.providers })
    try {
      await requestAuth(`${baseUrl}/signout${everywhere ? '?everywhere=true' : ''}`, {
        method: 'POST',
        ...requestCredentials(token),
      })
    } catch (error) {
      if (!storageError && started === authRevision) await refreshSession().catch(() => {})
      throw storageError ?? error
    } finally {
      if (storageError && started === authRevision) reportSessionError(storageError)
    }
    if (storageError) throw storageError
    if (started === authRevision) await refreshSession()
  }

  async function startTauriBridge(): Promise<(() => void) | void> {
    if (!tokenMode || !isTauri()) return

    try {
      const cleanup = await setupTauriListener(async (url) => {
        const started = authRevision
        try {
          await handleTauriDeepLink(url, baseUrl, (token) => {
            if (started === authRevision) return applySessionToken(token)
          }, async () => {
            if (started === authRevision) await refreshSession()
          })
        } catch (error) {
          if (started === authRevision) reportSessionError(error)
        }
      })
      if (bridgeError) {
        const previous = bridgeError
        bridgeError = null
        if (currentSessionError === previous) reportSessionError(null)
      }
      return cleanup
    } catch (error) {
      bridgeError = error
      reportSessionError(error)
      throw error
    }
  }

  /**
   * Fetch wrapper that automatically handles authentication:
   * - Adds Authorization header if a token is stored (Tauri/mobile), but only for the auth base URL's origin and `fetchOrigins`
   * - Sends cookies in cookie mode
   * - Stores refreshed tokens from X-Refreshed-Token on successful responses from those origins
   */
  async function authFetch(rawInput: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    // Resolve once, so the URL checked for trust is the URL that is requested, whatever `<base>` says.
    const input = resolveRequestInput(rawInput)
    // Other destinations never receive Gau's bearer token or default credentials.
    if (!isTrustedRequest(input, trustedOrigins)) return globalThis.fetch(input, init)

    const token = getToken()
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))

    if (token) headers.set('Authorization', `Bearer ${token}`)

    const res = await globalThis.fetch(input, {
      ...init,
      headers,
      credentials: tokenMode ? 'omit' : (init.credentials ?? credentials),
    })

    // The final response must also be trusted: a redirect can leave the trusted origins.
    if (token && getToken() === token && isTrustedRefreshResponse(res, trustedOrigins)) handleRefreshedToken(res, baseUrl, tokenStore)

    return res
  }

  const client: CoreAuthClient<TAuth> = {
    baseUrl,
    strategy,
    fetchOrigins: fetchOrigins && Object.freeze([...fetchOrigins]),
    setSession(session) {
      if (tokenMode) return
      if (currentSession.user?.id !== session.user?.id) {
        authRevision++
        bumpSessionGeneration(scope)
      }
      revision++
      sessionLoaded = true
      setCurrentSession(session)
      recordSessionUser(scope, session.user?.id)
    },
    get session() {
      return currentSession
    },
    get sessionError() {
      return currentSessionError
    },
    get sessionLoaded() {
      return sessionLoaded
    },
    onSessionError(listener: (error: unknown | null) => void) {
      errorListeners.add(listener)
      return () => errorListeners.delete(listener)
    },
    fetch: authFetch,
    refreshSession,
    applySessionToken,
    handleRedirectCallback,
    onSessionChange,
    signIn,
    linkAccount,
    unlinkAccount,
    signOut,
    startTauriBridge,
  }

  Object.defineProperty(client, 'tokenStore', { value: tokenStore })
  const pluginHooks = setupClientPlugins(client, plugins ?? {}, {
    baseUrl,
    get session() { return currentSession },
    refreshSession,
    async request(path, init) {
      const auth = requestCredentials(getToken())
      const headers = new Headers(init?.headers)
      new Headers(auth.headers).forEach((value, key) => headers.set(key, value))
      return requestAuth(`${baseUrl}${path}`, { ...init, ...auth, headers })
    },
  })
  return client as AuthClient<TAuth, TPlugins>
}

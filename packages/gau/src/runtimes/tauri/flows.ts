import type { ProviderIds, SignInProviderIds } from '../../core/createAuth'
import { type Attempt, createAttempt } from '../../client/shared/attempt'
import { callbackError, ErrorCodes, GauClientError } from '../../client/shared/errors'
import { canRetryExchange, exchangeSessionCode } from '../../client/shared/oauth'
import { isRecord, readAuthJson, requestAuth, runAuthAction } from '../../client/shared/request'
import { canonicalBaseUrl } from '../../client/shared/origins'
import { generatePKCE, getSessionGeneration, getSessionToken, sessionScope, type TokenStore } from '../../client/token'
import { base64UrlEncode } from '../../core/encoding'
import { isTauri } from './index'

function buildAuthUrl(
  baseUrl: string,
  path: string,
  { redirectTo, codeChallenge, redirect }: { redirectTo: string, codeChallenge: string, redirect?: 'false' },
) {
  const params = new URLSearchParams({ redirectTo })
  params.set('code_challenge', codeChallenge)
  if (redirect)
    params.set('redirect', redirect)
  return `${baseUrl}/${path}?${params.toString()}`
}

/**
 * Without `redirectOverride`, returns to `<scheme>://oauth/callback`. Register the scheme with the app
 * and allow it in the server's `redirectSchemes` (e.g. `myapp:`).
 */
export async function signInWithTauri<const TAuth = unknown, P extends SignInProviderIds<TAuth> = SignInProviderIds<TAuth>>(
  provider: P,
  baseUrl: string,
  scheme: string | undefined,
  redirectOverride?: string,
  { navigate = true }: { navigate?: boolean } = {},
) {
  if (!isTauri())
    return

  return runAuthAction(async () => {
    baseUrl = canonicalBaseUrl(baseUrl)
    const scope = sessionScope(baseUrl)
    const generation = getSessionGeneration(scope)
    const callback = parseCallback(scheme, redirectOverride)
    const { codeVerifier, codeChallenge } = await generatePKCE()
    if (generation !== getSessionGeneration(scope)) throw new GauClientError(ErrorCodes.INVALID_PROOF)
    // The server keeps existing query parameters when it appends `code` or `error`.
    const state = withState(callback)
    const url = buildAuthUrl(baseUrl, provider, { redirectTo: callback.href, codeChallenge })
    const attempt = signInAttempt(baseUrl)
    attempt.save({ verifier: codeVerifier, destination: callbackDestination(callback), state })
    if (navigate)
      await openInBrowser(url, attempt, state, scope)
    return url
  })
}

// One pending sign-in and one pending link at a time. A deep link completes one only when it
// returns to the exact callback destination with that attempt's `state`; anything else is
// ignored and leaves it pending.
interface PendingAttempt {
  /** Scheme, host and path of the callback, without query or fragment. */
  destination: string
  state: string
}

interface SignInAttempt extends PendingAttempt {
  verifier: string
}

interface LinkAttempt extends PendingAttempt {
  provider: string
}

function signInAttempt(baseUrl: string) {
  const scope = sessionScope(baseUrl)
  return createAttempt<SignInAttempt>(() => localStorage, `gau-signin-attempt:${scope}`, scope)
}

function linkAttempt(baseUrl: string) {
  const scope = sessionScope(baseUrl)
  return createAttempt<LinkAttempt>(() => localStorage, `gau-link-attempt:${scope}`, scope)
}

/** The redirect back into the app: an absolute override, or the app's deep link. */
function parseCallback(scheme: string | undefined, redirectOverride: string | undefined): URL {
  // A relative path such as a shared web `redirectTo` has no meaning in the app, so it falls back to the deep link.
  const override = redirectOverride !== undefined && URL.canParse(redirectOverride) ? redirectOverride : undefined
  if (override === undefined && !scheme)
    throw new GauClientError(ErrorCodes.INVALID_REQUEST, undefined, 'Set "scheme" to your app\'s deep-link scheme, for example "myapp".')
  const value = override ?? `${scheme}://oauth/callback`
  if (!URL.canParse(value))
    throw new GauClientError(ErrorCodes.INVALID_REQUEST, undefined, 'Set "scheme" to a valid deep-link scheme, for example "myapp".')
  return new URL(value)
}

function callbackDestination(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname}`
}

/** Add a fresh `state` to the callback. The server keeps it when it appends its result. */
function withState(callback: URL): string {
  const state = base64UrlEncode(crypto.getRandomValues(new Uint8Array(24)))
  callback.searchParams.set('state', state)
  return state
}

function returnsTo(url: URL, attempt: PendingAttempt): boolean {
  const states = url.searchParams.getAll('state')
  return callbackDestination(url) === attempt.destination && states.length === 1 && states[0] === attempt.state
}

/** Forget the pending sign-in, for example on sign-out. */
export function clearTauriSignIn(baseUrl: string) {
  signInAttempt(baseUrl).clear()
}

/** Forget the pending account link, for example on sign-out. */
export function clearTauriLink(baseUrl: string) {
  linkAttempt(baseUrl).clear()
}

/** Open the URL, forgetting the attempt again if the browser cannot be opened. */
async function openInBrowser(url: string, attempt: Attempt<PendingAttempt>, state: string, scope: string) {
  try {
    const { openUrl } = await import('@tauri-apps/plugin-opener')
    const pending = attempt.read()
    if (pending?.state !== state || pending.generation !== getSessionGeneration(scope))
      throw new GauClientError(ErrorCodes.INVALID_PROOF)
    await openUrl(url)
  }
  catch (error) {
    if (attempt.read()?.state === state)
      attempt.clear()
    throw error
  }
}

export async function setupTauriListener(
  handler: (url: string) => Promise<void>,
): Promise<(() => void) | void> {
  if (!isTauri())
    return

  return runAuthAction(async () => {
    const { getCurrent, onOpenUrl } = await import('@tauri-apps/plugin-deep-link')
    const open = (urls: string[] | null) => urls?.forEach(url => void handler(url))
    const unlisten = await onOpenUrl(open)
    try {
      // The link that started the app arrived before this listener.
      open(await getCurrent())
    }
    catch (error) {
      unlisten()
      throw error
    }
    return unlisten
  })
}

const exchanging = new Set<string>()

export async function handleTauriDeepLink(
  url: string,
  baseUrl: string,
  onToken: (token: string) => Promise<void> | void,
  onLinked?: (provider: string) => Promise<void> | void,
) {
  if (!URL.canParse(url))
    return
  baseUrl = canonicalBaseUrl(baseUrl)
  const scope = sessionScope(baseUrl)
  const parsed = new URL(url)
  const failure = parsed.searchParams.get('error')
  const code = parsed.searchParams.get('code')
  const linked = parsed.searchParams.getAll('linked')

  // A finished link keeps the current session, so it returns `linked=<provider>` and no code.
  const link = linkAttempt(baseUrl).read()
  if (link && returnsTo(parsed, link)) {
    const finished = !failure && linked.length === 1 && linked[0] === link.provider
    if (code || !(finished || (failure && !linked.length)))
      return
    clearTauriLink(baseUrl)
    if (link.generation !== getSessionGeneration(scope)) return
    await runAuthAction(async () => {
      if (failure)
        throw callbackError(failure)
      await onLinked?.(link.provider)
    })
    return
  }
  if (linked.length)
    return

  const attempt = signInAttempt(baseUrl).read()
  if (!attempt || !returnsTo(parsed, attempt) || (!failure && !code))
    return

  // The same link can arrive twice, for example from the launch URL and the listener.
  if (exchanging.has(attempt.state))
    return
  exchanging.add(attempt.state)
  // A sign-in started in the meantime keeps its own attempt.
  const forget = () => {
    if (signInAttempt(baseUrl).read()?.state === attempt.state) clearTauriSignIn(baseUrl)
  }
  await runAuthAction(async () => {
    try {
      if (failure)
        throw callbackError(failure)
      const token = await exchangeSessionCode(baseUrl, code!, attempt.verifier)
      forget()
      // Sign-out or another sign-in since launch makes this attempt stale.
      if (attempt.generation === getSessionGeneration(scope))
        await onToken(token)
    }
    catch (error) {
      if (!canRetryExchange(error)) forget()
      throw error
    }
    finally {
      exchanging.delete(attempt.state)
    }
  })
}

/**
 * Without `redirectOverride`, returns to `<scheme>://oauth/callback`. Register the scheme with the app
 * and allow it in the server's `redirectSchemes` (e.g. `myapp:`).
 */
export async function linkAccountWithTauri<const TAuth = unknown, P extends ProviderIds<TAuth> = ProviderIds<TAuth>>(
  provider: P,
  baseUrl: string,
  scheme: string | undefined,
  redirectOverride?: string,
  { navigate = true, tokenStore }: { navigate?: boolean, tokenStore?: TokenStore } = {},
) {
  if (!isTauri())
    return

  return runAuthAction(async () => {
    baseUrl = canonicalBaseUrl(baseUrl)
    const scope = sessionScope(baseUrl)
    const generation = getSessionGeneration(scope)
    const callback = parseCallback(scheme, redirectOverride)
    const token = getSessionToken(baseUrl, tokenStore)
    if (!token) throw new GauClientError(ErrorCodes.UNAUTHORIZED)

    const state = withState(callback)
    // The challenge marks this as a native link. Links issue no code, so the verifier is not kept.
    const { codeChallenge } = await generatePKCE()
    const current = () => generation === getSessionGeneration(scope) && token === getSessionToken(baseUrl, tokenStore)
    if (!current()) throw new GauClientError(ErrorCodes.INVALID_PROOF)
    const linkUrl = buildAuthUrl(baseUrl, `link/${provider}`, { redirectTo: callback.href, codeChallenge, redirect: 'false' })
    // Obtain a short-lived, one-time browser handoff. Never put a session JWT in a URL.
    const response = await requestAuth(linkUrl, { credentials: 'omit', headers: { Authorization: `Bearer ${token}` } })
    const data = await readAuthJson(response)
    const handoff = isRecord(data) && typeof data.url === 'string' && URL.canParse(data.url) ? new URL(data.url) : null
    const expected = new URL(linkUrl)
    if (!handoff || handoff.origin !== expected.origin || handoff.pathname !== expected.pathname || !handoff.searchParams.has('link_code'))
      throw new GauClientError(ErrorCodes.INVALID_RESPONSE, response.status)
    if (!current()) throw new GauClientError(ErrorCodes.INVALID_PROOF)
    const attempt = linkAttempt(baseUrl)
    attempt.save({ provider, destination: callbackDestination(callback), state })
    if (navigate)
      await openInBrowser(handoff.href, attempt, state, scope)
    return handoff.href
  })
}

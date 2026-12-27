import { BROWSER } from 'esm-env'
import { randomToken, s256 } from '../core/encoding'
import { ErrorCodes, GauClientError } from './shared/errors'
import { canonicalBaseUrl } from './shared/origins'

export type SessionStrategy = 'cookie' | 'token'
export type TokenStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export const SESSION_TOKEN_KEY = '__gau-session-token'
export const REFRESHED_TOKEN_HEADER = 'X-Refreshed-Token'

export function sessionScope(baseUrl: string, strategy: SessionStrategy = 'token') {
  return `${strategy}:${canonicalBaseUrl(baseUrl)}`
}

export function sessionTokenKey(baseUrl: string) {
  return `${SESSION_TOKEN_KEY}:${sessionScope(baseUrl)}`
}

function accessStore<T>(store: TokenStore | undefined, action: (storage: TokenStore) => T): T {
  try {
    return action(store ?? localStorage)
  } catch {
    throw new GauClientError(ErrorCodes.TOKEN_STORAGE_FAILED)
  }
}

export function storeSessionToken(token: string, baseUrl: string, store?: TokenStore) {
  if (!store && !BROWSER) throw new GauClientError(ErrorCodes.TOKEN_STORAGE_FAILED)
  const key = sessionTokenKey(baseUrl)
  accessStore(store, storage => {
    storage.setItem(key, token)
    if (storage.getItem(key) !== token) throw new GauClientError(ErrorCodes.TOKEN_STORAGE_FAILED)
  })
}

export function getSessionToken(baseUrl: string, store?: TokenStore): string | null {
  if (!store && !BROWSER) return null
  const token = accessStore(store, storage => storage.getItem(sessionTokenKey(baseUrl)))
  if (token !== null && typeof token !== 'string') throw new GauClientError(ErrorCodes.TOKEN_STORAGE_FAILED)
  return token
}

export function clearSessionToken(baseUrl: string, store?: TokenStore) {
  if (!store && !BROWSER) return
  const key = sessionTokenKey(baseUrl)
  accessStore(store, storage => {
    storage.removeItem(key)
    if (storage.getItem(key) !== null) throw new GauClientError(ErrorCodes.TOKEN_STORAGE_FAILED)
  })
}

/** Moves the token that gau 1.x stored in localStorage to the key for this auth URL. */
export function moveV1SessionToken(baseUrl: string, store?: TokenStore) {
  if (!BROWSER) return
  try {
    const token = localStorage.getItem(SESSION_TOKEN_KEY)
    if (!token) return
    // Removed first, so a failed move can't bring the session back after signing out.
    localStorage.removeItem(SESSION_TOKEN_KEY)
    if (!getSessionToken(baseUrl, store)) storeSessionToken(token, baseUrl, store)
  } catch {}
}

export const SESSION_GENERATION_KEY = '__gau-session-generation'
export const SESSION_USER_KEY = '__gau-session-user'
const generations = new Map<string, number>()

/** Invalidate pending attempts across reloads and tabs, with a fallback for blocked storage. */
export function getSessionGeneration(scope: string): number {
  const memory = generations.get(scope) ?? 0
  if (BROWSER) {
    try {
      const value = Number(localStorage.getItem(`${SESSION_GENERATION_KEY}:${scope}`))
      if (Number.isSafeInteger(value)) return Math.max(value, memory)
    } catch {}
  }
  return memory
}

export function bumpSessionGeneration(scope: string) {
  if (!BROWSER) return
  const next = getSessionGeneration(scope) + 1
  generations.set(scope, next)
  try {
    localStorage.setItem(`${SESSION_GENERATION_KEY}:${scope}`, String(next))
  } catch {}
}

/** Records which user this origin last saw. Writes only when it changed, so other tabs get one storage event per change. */
export function recordSessionUser(scope: string, userId: string | undefined): void {
  const key = `${SESSION_USER_KEY}:${scope}`
  if (!BROWSER)
    return
  try {
    if (localStorage.getItem(key) === (userId ?? null))
      return
    if (userId) localStorage.setItem(key, userId)
    else localStorage.removeItem(key)
  }
  catch {}
}

export function handleRefreshedToken(response: Response, baseUrl: string, store?: TokenStore): void {
  const refreshed = response.headers.get(REFRESHED_TOKEN_HEADER)
  if (refreshed)
    storeSessionToken(refreshed, baseUrl, store)
}

export async function generatePKCE() {
  if (!BROWSER || !window.crypto || !window.crypto.subtle)
    throw new Error('PKCE relies on window.crypto, which is not available in this environment.')

  const codeVerifier = randomToken()
  return { codeVerifier, codeChallenge: await s256(codeVerifier) }
}

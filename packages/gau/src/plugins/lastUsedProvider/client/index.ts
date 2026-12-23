import type { GauClientPlugin } from '../../../client/shared/plugins'
import { LAST_PROVIDER_COOKIE_NAME } from '../shared'

export { LAST_PROVIDER_COOKIE_NAME } from '../shared'

export interface LastUsedProviderClientOptions {
  /**
   * Server-rendered value from auth.getLastUsedProvider(request). When set, the client starts with
   * exactly this value so hydration matches the server. Otherwise it reads the cookie, then local storage.
   */
  initial?: string | null
  /** Must match the server option. */
  cookieName?: string
}

const providerKey = 'gau:last-provider'
const pendingKey = 'gau:last-provider:pending'
const pendingLifetime = 10 * 60 * 1000

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null
  try {
    const prefix = `${name}=`
    const cookie = document.cookie.split(';').map(part => part.trim()).find(part => part.startsWith(prefix))
    return cookie ? decodeURIComponent(cookie.slice(prefix.length)) || null : null
  } catch {
    return null
  }
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {}
}

function readPendingProvider(): string | null {
  const raw = readStorage(pendingKey)
  if (!raw) return null
  try {
    const entry = JSON.parse(raw)
    if (typeof entry?.provider !== 'string' || !entry.provider || typeof entry.at !== 'number') return null
    const age = Date.now() - entry.at
    return age >= 0 && age < pendingLifetime ? entry.provider : null
  } catch {
    return null
  }
}

export function lastUsedProviderClient({
  initial, cookieName = LAST_PROVIDER_COOKIE_NAME,
}: LastUsedProviderClientOptions = {}): GauClientPlugin<'lastUsedProvider', { lastUsedProvider: string | null }> {
  return {
    id: 'lastUsedProvider',
    setup(host) {
      const browser = typeof document !== 'undefined'
      return {
        state: {
          lastUsedProvider: initial !== undefined ? initial : browser ? readCookie(cookieName) ?? readStorage(providerKey) : null,
        },
        onSignIn(provider) {
          if (browser) writeStorage(pendingKey, JSON.stringify({ provider, at: Date.now() }))
        },
        onSessionChange(next, previous) {
          if (!browser || !next.user || next.user.id === previous.user?.id) return
          const provider = readCookie(cookieName) ?? readPendingProvider()
          writeStorage(pendingKey, null)
          if (provider === null) return
          const lastUsedProvider = next.providers.includes(provider) ? provider : null
          writeStorage(providerKey, lastUsedProvider)
          host.setState({ lastUsedProvider })
        },
      }
    },
  }
}

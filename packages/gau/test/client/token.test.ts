import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import * as tokenHelpers from '../../src/client/token'
import { REFRESHED_TOKEN_HEADER, SESSION_TOKEN_KEY } from '../../src/client/token'

vi.mock('esm-env', () => ({ BROWSER: true }))

const localStorageMock = (() => {
  let store: Record<string, string> = {}
  return {
    getItem: (key: string) => store[key] || null,
    setItem: (key: string, value: string) => { store[key] = value.toString() },
    removeItem: (key: string) => { delete store[key] },
    clear: () => { store = {} },
  }
})()

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock })

describe('token helpers', () => {
  beforeEach(() => {
    localStorageMock.clear()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('constants', () => {
    it('exports SESSION_TOKEN_KEY', () => {
      expect(SESSION_TOKEN_KEY).toBe('__gau-session-token')
    })

    it('exports REFRESHED_TOKEN_HEADER', () => {
      expect(REFRESHED_TOKEN_HEADER).toBe('X-Refreshed-Token')
    })
  })

  describe('token storage', () => {
    it('storeSessionToken should set localStorage only (not cookies)', () => {
      tokenHelpers.storeSessionToken('my-secret-token', '/api/auth')
      expect(localStorageMock.getItem(tokenHelpers.sessionTokenKey('/api/auth'))).toBe('my-secret-token')
    })

    it('getSessionToken should retrieve from localStorage', () => {
      localStorageMock.setItem(tokenHelpers.sessionTokenKey('/api/auth'), 'my-retrieved-token')
      expect(tokenHelpers.getSessionToken('/api/auth')).toBe('my-retrieved-token')
    })

    it('getSessionToken returns null when not set', () => {
      expect(tokenHelpers.getSessionToken('/api/auth')).toBeNull()
    })

    it('clearSessionToken should remove from localStorage', () => {
      localStorageMock.setItem(tokenHelpers.sessionTokenKey('/api/auth'), 'token-to-clear')
      tokenHelpers.clearSessionToken('/api/auth')
      expect(localStorageMock.getItem(tokenHelpers.sessionTokenKey('/api/auth'))).toBeNull()
    })
  })

  describe('handleRefreshedToken', () => {
    it('stores token when X-Refreshed-Token header is present', () => {
      const response = new Response(null, {
        headers: { [REFRESHED_TOKEN_HEADER]: 'new-refreshed-token' },
      })
      tokenHelpers.handleRefreshedToken(response, '/api/auth')
      expect(localStorageMock.getItem(tokenHelpers.sessionTokenKey('/api/auth'))).toBe('new-refreshed-token')
    })

    it('does nothing when header is not present', () => {
      localStorageMock.setItem(tokenHelpers.sessionTokenKey('/api/auth'), 'original-token')
      const response = new Response(null)
      tokenHelpers.handleRefreshedToken(response, '/api/auth')
      expect(localStorageMock.getItem(tokenHelpers.sessionTokenKey('/api/auth'))).toBe('original-token')
    })
  })

  describe('generatePKCE', () => {
    beforeEach(() => {
      vi.stubGlobal('window', {
        crypto: globalThis.crypto,
      })
      vi.stubGlobal('TextEncoder', TextEncoder)
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('should generate a verifier and challenge', async () => {
      const { codeVerifier, codeChallenge } = await tokenHelpers.generatePKCE()
      expect(codeVerifier).toBeDefined()
      expect(codeChallenge).toBeDefined()
      expect(typeof codeVerifier).toBe('string')
      expect(typeof codeChallenge).toBe('string')
    })
  })
})

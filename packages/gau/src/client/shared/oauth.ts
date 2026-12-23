import { generatePKCE, getSessionGeneration } from '../token'
import { ErrorCodes, GauClientError } from './errors'
import { requestAuth, readAuthJson, isRecord } from './request'
import { createAttempt } from './attempt'

export async function exchangeSessionCode(baseUrl: string, code: string, codeVerifier: string): Promise<string> {
  const response = await requestAuth(`${baseUrl}/token`, {
    method: 'POST',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier }),
  })
  const result = await readAuthJson(response)
  if (!isRecord(result) || typeof result.token !== 'string' || !result.token)
    throw new GauClientError(ErrorCodes.INVALID_RESPONSE, response.status)
  return result.token
}

/** Whether the server may not have used the code, so the same exchange can be tried again. */
export function canRetryExchange(error: unknown) {
  return error instanceof GauClientError && (error.code === ErrorCodes.NETWORK_ERROR || (error.status ?? 0) >= 500)
}

export function browserCallback(redirectTo: string): string {
  const url = new URL(redirectTo, window.location.href)
  if (url.origin !== window.location.origin)
    throw new GauClientError(ErrorCodes.INVALID_REDIRECT_URL)
  return url.href
}

export function createPendingLink(scope: string) {
  const attempt = createAttempt<{ provider: string }>(() => window.sessionStorage, `gau:link:${scope}`, scope)
  return {
    start(provider: string) {
      try {
        attempt.save({ provider })
      } catch {}
    },
    get(): string | null {
      const link = attempt.read()
      return link && link.generation === getSessionGeneration(scope) ? link.provider : null
    },
    clear: attempt.clear,
  }
}

export function createBrowserOAuthFlow(baseUrl: string, scope: string) {
  const storageKey = `gau:oauth:${scope}`
  const attempt = createAttempt<{ verifier: string }>(() => window.sessionStorage, storageKey, scope)
  return {
    async authorize(provider: string, options?: { redirectTo?: string }) {
      const generation = getSessionGeneration(scope)
      const redirectTo = browserCallback(options?.redirectTo ?? window.location.origin)
      const { codeVerifier: verifier, codeChallenge: challenge } = await generatePKCE()
      if (generation !== getSessionGeneration(scope)) throw new GauClientError(ErrorCodes.INVALID_PROOF)
      const url = new URL(`${baseUrl}/${provider}`)
      url.searchParams.set('code_challenge', challenge)
      url.searchParams.set('redirectTo', redirectTo)
      attempt.save({ verifier })
      return url.href
    },
    /** Whether a sign-in started in this tab has not returned yet. */
    pending() {
      try {
        return window.sessionStorage.getItem(storageKey) !== null
      }
      catch {
        return false
      }
    },
    /** Forget a sign-in that has not returned yet. */
    clear: attempt.clear,
    /** Exchanges the code and returns the session token with the session generation recorded at launch. */
    async complete(code: string): Promise<{ token: string, generation: number }> {
      const proof = attempt.read()
      if (!proof) throw new GauClientError(ErrorCodes.INVALID_PROOF)
      // A sign-in started while this one was exchanging keeps its own verifier.
      const forget = () => {
        if (attempt.read()?.verifier === proof.verifier) attempt.clear()
      }
      try {
        const token = await exchangeSessionCode(baseUrl, code, proof.verifier)
        forget()
        return { token, generation: proof.generation }
      } catch (error) {
        if (!canRetryExchange(error)) forget()
        throw error
      }
    },
  }
}

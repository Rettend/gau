import type { ProviderIds, SignInProviderIds } from '../../core/createAuth'
import { randomSecret, sha256 } from '../../email/crypto'
import { ATTEMPT_TTL, createAttempt } from './attempt'
import { ErrorCodes, GauClientError } from './errors'

export interface EmailStartOptions {
  email: string
  redirectTo?: string
  challengeId?: never
  code?: never
}

export interface EmailVerifyOptions {
  challengeId: string
  code: string
  email?: never
}

export interface EmailChallengeResult {
  status: 'verification-required'
  challengeId: string
  expiresAt: number
  retryAfter: number
}

export interface EmailAuthenticatedResult {
  status: 'authenticated'
}

export type EmailOptions = EmailStartOptions | EmailVerifyOptions
export type EmailResult<O extends EmailOptions> = O extends EmailStartOptions
  ? EmailChallengeResult
  : EmailAuthenticatedResult
interface ProviderAction<Ids extends string, R, Options> {
  <O extends EmailOptions>(provider: 'email' extends Ids ? 'email' : never, options: O): Promise<EmailResult<O>>
  <P extends Exclude<Ids, 'email'>>(
    provider: P,
    options?: { redirectTo?: string, navigate?: boolean } & Options,
  ): Promise<R>
}

/** OAuth sign-in returns the URL and opens it by default where a browser is available. */
export type SignInAction<T> = ProviderAction<SignInProviderIds<T>, string, unknown>
export type AuthAction<T, R, Options = unknown> = ProviderAction<ProviderIds<T>, R, Options>

interface EmailProof {
  verifier: string
  generation: number
  linking: boolean
}

/** Proof stays in the initiating client, including across page reloads. */
export function createEmailFlow(scope: string) {
  const proofs = new Map<string, EmailProof>()
  const attempt = (id: string) => createAttempt<EmailProof>(() => sessionStorage, `gau:email:${scope}:${id}`, scope)
  return {
    async start() {
      const verifier = randomSecret()
      return { verifier, clientChallenge: await sha256(verifier) }
    },
    save(id: string, proof: EmailProof, expiresAt: number) {
      proofs.set(id, proof)
      try {
        // The server's expiry can be longer than the default, and the device clock can be off.
        attempt(id).save(proof, Math.max(expiresAt, Date.now() + ATTEMPT_TTL))
      } catch {}
    },
    get(id: string, generation: number, linking: boolean) {
      const proof = proofs.get(id) ?? attempt(id).read()
      if (!proof || proof.generation !== generation || proof.linking !== linking)
        throw new GauClientError(ErrorCodes.INVALID_PROOF, undefined, 'Request a new email in this browser before entering a code.')
      return proof.verifier
    },
    clear(id: string) {
      proofs.delete(id)
      attempt(id).clear()
    },
  }
}

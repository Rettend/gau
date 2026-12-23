import type { ErrorCode } from '../../shared/errorCodes'
import { ErrorCodes, ErrorMessages } from '../../shared/errorCodes'

export { type ErrorCode, ErrorCodes } from '../../shared/errorCodes'

const clientErrorBrand = Symbol.for('@rttnd/gau/GauClientError')

/** A failed auth action. `status` is undefined when there is no HTTP response. */
export class GauClientError extends Error {
  readonly [clientErrorBrand] = true

  // Framework-specific bundles can use a different copy of this class than the
  // vanilla client supplied by the app. `instanceof` still works across them.
  static override [Symbol.hasInstance](value: unknown): boolean {
    return this === GauClientError
      ? value instanceof Error && (value as GauClientError)[clientErrorBrand] === true
      : super[Symbol.hasInstance](value)
  }

  constructor(
    readonly code: ErrorCode | (string & {}),
    readonly status?: number,
    message: string = ErrorMessages[code as ErrorCode],
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'GauClientError'
  }
}

/** The error for an `error` parameter the server added to a sign-in or link redirect. */
export function callbackError(failure: string): GauClientError {
  const known = Object.hasOwn(ErrorCodes, failure)
  return new GauClientError(known ? failure as ErrorCode : failure === 'access_denied' ? ErrorCodes.OAUTH_CANCELLED : ErrorCodes.CLIENT_FLOW_FAILED)
}

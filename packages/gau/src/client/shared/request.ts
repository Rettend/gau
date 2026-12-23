import { ErrorCodes, GauClientError } from './errors'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function fetchAuth(url: string, init?: RequestInit): Promise<Response> {
  try {
    const headers = new Headers(init?.headers)
    headers.set('Accept', 'application/json')
    return await fetch(url, { ...init, headers })
  } catch (cause) {
    throw new GauClientError(ErrorCodes.NETWORK_ERROR, undefined, undefined, { cause })
  }
}

export async function readAuthJson(response: Response): Promise<unknown> {
  const type = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (type === 'application/json') {
    try {
      return await response.json()
    } catch {}
  }
  throw new GauClientError(ErrorCodes.INVALID_RESPONSE, response.status)
}

export async function requireAuthSuccess(response: Response): Promise<Response> {
  if (response.ok) return response
  const data = await readAuthJson(response).catch(() => null)
  const error = isRecord(data) ? data.error : null
  if (isRecord(error) && typeof error.code === 'string' && typeof error.message === 'string')
    throw new GauClientError(error.code, response.status, error.message)
  throw new GauClientError(ErrorCodes.HTTP_ERROR, response.status)
}

export async function requestAuth(url: string, init?: RequestInit): Promise<Response> {
  return requireAuthSuccess(await fetchAuth(url, init))
}

/** Convert local failures, such as inaccessible storage or a browser that doesn't open. */
export async function runAuthAction<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (error instanceof GauClientError) throw error
    throw new GauClientError(ErrorCodes.CLIENT_FLOW_FAILED, undefined, undefined, { cause: error })
  }
}

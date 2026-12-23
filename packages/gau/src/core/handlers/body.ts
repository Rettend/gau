import { ErrorCodes, GauError } from '../errors'

const maxBodyBytes = 4096

export async function readBodyText(request: Request): Promise<string> {
  const length = Number(request.headers.get('Content-Length'))
  if (length > maxBodyBytes) throw new GauError(ErrorCodes.PAYLOAD_TOO_LARGE)
  if (!request.body) return ''

  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > maxBodyBytes) {
        // Cancellation of a tee may wait on another consumer; do not hold up the error.
        void reader.cancel().catch(() => {})
        throw new GauError(ErrorCodes.PAYLOAD_TOO_LARGE)
      }
      text += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    if (error instanceof GauError) throw error
    throw new GauError(ErrorCodes.INVALID_REQUEST)
  } finally {
    reader.releaseLock()
  }
}

export async function readJsonBody(request: Request): Promise<unknown> {
  const text = await readBodyText(request)
  try {
    return JSON.parse(text)
  } catch {
    throw new GauError(ErrorCodes.INVALID_REQUEST, 'Invalid JSON body')
  }
}

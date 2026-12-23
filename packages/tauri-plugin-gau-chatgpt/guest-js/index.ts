/** Account-picker data only. Credentials remain in the native store. */
export interface ChatGPTAccount {
  id: string
  clientId: string
  issuer: string
  subject: string
  email: string | null
  emailVerified: boolean | null
  name: string | null
  picture: string | null
  scopes: string[]
  status: 'ready' | 'identity-only' | 'signed-out' | 'reauth-required'
  /** Unix milliseconds. */
  createdAt: number
  /** Unix milliseconds. */
  updatedAt: number
}

export interface ChatGPTSignOutResult {
  account: ChatGPTAccount
  revocation: 'revoked' | 'not-attempted' | 'failed'
}

export interface ChatGPTSignInOptions {
  accountId?: string
  prompt?: 'consent'
  signal?: AbortSignal
}

export interface ChatGPTClient {
  signIn: (options?: ChatGPTSignInOptions) => Promise<ChatGPTAccount>
  listAccounts: () => Promise<ChatGPTAccount[]>
  signOut: (accountId: string) => Promise<ChatGPTSignOutResult>
  /**
   * Delete every saved account so the user can connect again. Offer this when a call fails
   * with the `store_unreadable` code. Saved tokens are not revoked with OpenAI. Needs the
   * `gau-chatgpt:allow-chatgpt-reset` permission, which `gau-chatgpt:default` doesn't include.
   */
  reset: () => Promise<void>
  /** Select an account explicitly. Rust supplies its credentials for each request. */
  createFetch: (accountId: string) => typeof globalThis.fetch
  /** Abort this client's pending operations. Saved accounts are not removed. */
  close: () => Promise<void>
}

// Every code the plugin returns. Apps show these messages to users, so say what to do next.
const signInAgain = 'Sign in to ChatGPT again.'
const expired = 'Your ChatGPT sign-in has expired. Sign in again.'
const tryLater = 'ChatGPT is not responding as expected. Try again later.'
const setup = 'This app is not set up correctly for ChatGPT connections.'
const ERROR_MESSAGES: Record<string, string> = {
  // Bindings
  cancelled: 'The operation was cancelled.',
  client_closed: 'This ChatGPT client is closed.',
  invalid_account: 'Choose a ChatGPT account.',
  invalid_response: 'The ChatGPT connection returned an unexpected response. Try again.',
  unsupported_url: 'Only OpenAI model and Responses API requests are supported.',
  // Accounts
  account_required: 'Choose a ChatGPT account.',
  account_not_found: 'This ChatGPT account is no longer connected. Connect it again.',
  reauth_required: signInAgain,
  invalid_credential: signInAgain,
  insufficient_scope: 'This ChatGPT account has not allowed API access. Sign in again and allow it.',
  connection_changed: 'Your ChatGPT accounts changed during sign-in. Try again.',
  identity_mismatch: 'You signed in with a different ChatGPT account. Sign in with the account you chose.',
  registration_exists: 'This ChatGPT account is already connected. Choose it to sign in again.',
  client_id_mismatch: 'Sign-in did not match the account you chose. Try again.',
  registration_incomplete: 'ChatGPT sign-in did not finish. Try again.',
  refresh_not_available: 'ChatGPT does not allow renewing this sign-in yet. Try again later.',
  revocation_failed: 'ChatGPT did not confirm the sign-out. Try again.',
  // Sign-in
  access_denied: 'ChatGPT sign-in was declined.',
  authorization_failed: 'ChatGPT sign-in failed. Try again.',
  authorization_timeout: 'Sign-in timed out. Try again.',
  invalid_callback: 'The sign-in response was not valid. Try again.',
  state_mismatch: 'The sign-in response did not match this attempt. Try again.',
  invalid_attempt: 'Sign-in could not start. Try again.',
  listener_unavailable: 'Could not wait for the sign-in response. Try again.',
  browser_unavailable: 'Could not open your browser. Check that a default browser is set.',
  browser_open_failed: 'Could not open your browser. Check that a default browser is set.',
  invalid_clock: "Your device's clock is wrong. Correct it and try again.",
  invalid_configuration: setup,
  invalid_redirect_uri: setup,
  redirect_uri_changed: setup,
  invalid_host_id: setup,
  // OpenAI responses
  discovery_failed: tryLater,
  invalid_discovery: tryLater,
  invalid_jwks: tryLater,
  signing_key_unavailable: 'ChatGPT sign-in is not ready yet. Try again.',
  invalid_token_response: tryLater,
  token_request_failed: tryLater,
  temporarily_unavailable: tryLater,
  server_error: tryLater,
  invalid_id_token: 'ChatGPT sign-in could not be verified. Try again.',
  invalid_grant_response: 'ChatGPT returned an unusable sign-in. Sign in again.',
  invalid_grant: expired,
  invalid_refresh_token: expired,
  token_expired: expired,
  refresh_token_expired: expired,
  refresh_token_invalidated: expired,
  refresh_token_reused: expired,
  invalid_client: 'ChatGPT rejected this app. Sign in again.',
  unauthorized_client: 'ChatGPT rejected this app. Sign in again.',
  unsupported_grant_type: 'ChatGPT rejected the request. Sign in again.',
  invalid_request: 'ChatGPT rejected the request. Sign in again.',
  invalid_scope: 'ChatGPT rejected the requested access. Sign in again.',
  // Saved accounts
  store_busy: 'Saved ChatGPT accounts are in use. Try again.',
  store_unavailable: 'Could not open saved ChatGPT accounts. Try again.',
  store_unreadable: "Saved ChatGPT accounts can't be read. Reset them to connect again.",
  invalid_store: 'Could not save the ChatGPT account. Try again.',
  store_too_large: 'Too much ChatGPT account data to save.',
  keystore_unavailable: "Could not open your system's credential store. Unlock it and try again.",
  // Requests
  network_error: 'Could not reach ChatGPT. Check your connection and try again.',
  request_timeout: 'The ChatGPT request timed out. Try again.',
  timeout: 'The ChatGPT request timed out. Try again.',
  unsupported_request: 'Only OpenAI model and Responses API requests are supported.',
  channel_closed: 'The response stream was closed.',
  invalid_request_id: 'This ChatGPT request is no longer valid. Try again.',
  too_many_requests: 'Too many ChatGPT requests are in progress. Wait and try again.',
  transport_unavailable: 'Could not start ChatGPT requests. Restart the app.',
  native_task_failed: 'Something went wrong with the ChatGPT connection. Try again.',
  initialization_failed: 'The ChatGPT plugin is already set up.',
  unavailable: 'The app is closing.',
}

/** A safe error: arbitrary native/provider messages are never forwarded. */
export class ChatGPTError extends Error {
  readonly code?: string

  constructor(code?: string) {
    const safeCode = typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/i.test(code) ? code : undefined
    super(
      (safeCode && Object.hasOwn(ERROR_MESSAGES, safeCode) && ERROR_MESSAGES[safeCode]) ||
        // A code without a message still identifies the failure; it has passed the pattern check.
        (safeCode ? `ChatGPT request failed (${safeCode}).` : 'ChatGPT request failed.'),
    )
    this.name = 'ChatGPTError'
    this.code = safeCode
  }
}

type Core = typeof import('@tauri-apps/api/core')
type FetchEvent =
  | { type: 'response'; status: number; statusText: string; headers: [string, string][]; url: string }
  | { type: 'end' }
  // Response bytes. Tauri sends an array where the webview blocks its custom protocol.
  | ArrayBuffer
  | number[]

const CHANNEL_COMPLETION_TIMEOUT_MS = 60_000
const ignoreEvent = () => {}

function disposeChannel(channel: import('@tauri-apps/api/core').Channel<FetchEvent>): void {
  channel.onmessage = ignoreEvent
  if (typeof window === 'undefined') return
  // Tauri 2 has no public Channel.dispose. Match its cleanupCallback (present in API 2.6):
  // a native DROP can otherwise wait forever behind a missing channel message.
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { unregisterCallback?: (id: number) => void } })
    .__TAURI_INTERNALS__
  if (typeof internals?.unregisterCallback === 'function') internals.unregisterCallback(channel.id)
}

function nativeError(value: unknown): ChatGPTError {
  return value instanceof ChatGPTError
    ? value
    : new ChatGPTError(
        value && typeof value === 'object' && 'code' in value && typeof value.code === 'string'
          ? value.code
          : undefined,
      )
}

function accountId(value: string): void {
  if (typeof value !== 'string' || !value.trim()) throw new ChatGPTError('invalid_account')
}

function account(value: unknown): ChatGPTAccount {
  if (!value || typeof value !== 'object') throw new ChatGPTError('invalid_response')
  const data = value as Record<string, unknown>
  const nullableString = (key: string) => data[key] === null || typeof data[key] === 'string'
  if (
    !['id', 'clientId', 'issuer', 'subject'].every((key) => typeof data[key] === 'string') ||
    !['email', 'name', 'picture'].every(nullableString) ||
    !(data.emailVerified === null || typeof data.emailVerified === 'boolean') ||
    !Array.isArray(data.scopes) ||
    !data.scopes.every((scope) => typeof scope === 'string') ||
    typeof data.status !== 'string' ||
    !['ready', 'identity-only', 'signed-out', 'reauth-required'].includes(data.status) ||
    !['createdAt', 'updatedAt'].every((key) => Number.isSafeInteger(data[key]) && (data[key] as number) >= 0)
  )
    throw new ChatGPTError('invalid_response')
  // Pick fields rather than trusting a cast: even an incorrectly configured plugin cannot return credentials here.
  return {
    id: data.id as string,
    clientId: data.clientId as string,
    issuer: data.issuer as string,
    subject: data.subject as string,
    email: data.email as string | null,
    emailVerified: data.emailVerified as boolean | null,
    name: data.name as string | null,
    picture: data.picture as string | null,
    scopes: [...data.scopes] as string[],
    status: data.status as ChatGPTAccount['status'],
    createdAt: data.createdAt as number,
    updatedAt: data.updatedAt as number,
  }
}

function validateUrl(url: string): void {
  const parsed = new URL(url)
  const pathAllowed =
    ['/v1/models', '/v1/responses'].includes(parsed.pathname) || /^\/v1\/models\/[a-z0-9_.:-]+$/i.test(parsed.pathname)
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'api.openai.com' ||
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    !pathAllowed
  )
    throw new ChatGPTError('unsupported_url')
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Creates a lazy client for tauri-plugin-gau-chatgpt. Safe to construct during SSR. */
export function createChatGPT(): ChatGPTClient {
  let core: Promise<Core> | undefined
  let closed = false
  let closing: Promise<void> | undefined
  const pending = new Set<ReturnType<typeof operation>>()
  const loadCore = () => (core ??= import('@tauri-apps/api/core'))
  const assertOpen = () => {
    if (closed) throw new ChatGPTError('client_closed')
  }

  function operation(signal?: AbortSignal) {
    assertOpen()
    const controller = new AbortController()
    let error: Error | undefined
    let prepared: Promise<{ api: Core; requestId: string }> | undefined
    let native: { api: Core; requestId: string } | undefined
    let cancellation: Promise<void> | undefined

    function cancelNative(): Promise<void> {
      cancellation ??= (async () => {
        // Preparing can finish after abort. Reserve its ID, then cancel it without starting the operation.
        await prepared?.catch(ignoreEvent)
        if (native)
          await native.api
            .invoke('plugin:gau-chatgpt|chatgpt_cancel', { requestId: native.requestId })
            .catch(ignoreEvent)
      })()
      return cancellation
    }

    function abort(reason: Error): Promise<void> {
      if (!controller.signal.aborted) {
        error = reason
        controller.abort()
      }
      return cancelNative()
    }

    const onAbort = () => void abort(new DOMException('The operation was aborted.', 'AbortError'))
    const op = {
      signal: controller.signal,
      get error() {
        return error
      },
      check() {
        if (error) throw error
      },
      abort,
      finish() {
        pending.delete(op)
        signal?.removeEventListener('abort', onAbort)
      },
      wait<T>(promise: Promise<T>): Promise<T> {
        return new Promise<T>((resolve, reject) => {
          const aborted = () => {
            controller.signal.removeEventListener('abort', aborted)
            reject(error)
          }
          controller.signal.addEventListener('abort', aborted, { once: true })
          if (error) aborted()
          promise.then(
            (value) => {
              controller.signal.removeEventListener('abort', aborted)
              resolve(value)
            },
            (error) => {
              controller.signal.removeEventListener('abort', aborted)
              reject(error)
            },
          )
        })
      },
      prepare(kind: 'signIn' | 'fetch') {
        prepared = (async () => {
          const api = await loadCore()
          op.check()
          const requestId = await api.invoke<unknown>('plugin:gau-chatgpt|chatgpt_prepare', { kind })
          if (typeof requestId !== 'string' || !requestId) throw new ChatGPTError('invalid_response')
          native = { api, requestId }
          op.check()
          return native
        })()
        return prepared
      },
    }
    pending.add(op)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    return op
  }

  async function request<T>(command: string, args: Record<string, unknown> | undefined, decode: (value: unknown) => T) {
    const op = operation()
    try {
      const api = await op.wait(loadCore())
      op.check()
      return decode(await op.wait(api.invoke(command, args)))
    } catch (error) {
      throw op.error ?? nativeError(error)
    } finally {
      op.finish()
    }
  }

  function readBody(req: Request, op: ReturnType<typeof operation>): Promise<ArrayBuffer> {
    const body = req.body?.pipeThrough(new TransformStream(), { signal: op.signal })
    return op.wait(new Response(body).arrayBuffer())
  }

  function createFetch(selectedAccountId: string): typeof globalThis.fetch {
    assertOpen()
    accountId(selectedAccountId)
    return async (input, init) => {
      assertOpen()
      const req = new Request(input, init)
      validateUrl(req.url)
      const op = operation(req.signal)
      // Node forwards Request aborts through weak controller references. Keep the
      // input and normalized Requests alive until the response body finishes.
      const requests = new Set([req])
      if (input instanceof Request) requests.add(input)
      const result = deferred<Response>()
      let channel: import('@tauri-apps/api/core').Channel<FetchEvent> | undefined
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined
      const completion: {
        channel: 'pending' | 'response' | 'ended'
        native: 'pending' | 'fulfilled' | 'rejected'
      } = { channel: 'pending', native: 'pending' }
      let finished = false
      let completionTimeout: ReturnType<typeof globalThis.setTimeout> | undefined

      function cleanup() {
        requests.clear()
        if (completionTimeout !== undefined) {
          globalThis.clearTimeout(completionTimeout)
          completionTimeout = undefined
        }
        const activeChannel = channel
        channel = undefined
        if (activeChannel) disposeChannel(activeChannel)
        op.signal.removeEventListener('abort', aborted)
        op.finish()
      }

      function fail(error: Error, cancel = true) {
        if (finished) return
        finished = true
        result.reject(error)
        stream?.error(error)
        if (cancel) void op.abort(error)
        cleanup()
      }

      function aborted() {
        fail(op.error!, false)
      }

      function receive(event: FetchEvent) {
        if (finished) return
        try {
          if (!('type' in event)) {
            if (!stream) throw new ChatGPTError('invalid_response')
            stream.enqueue(new Uint8Array(event))
          } else if (event.type === 'response') {
            if (completion.channel !== 'pending') throw new ChatGPTError('invalid_response')
            const noBody = req.method === 'HEAD' || [204, 205, 304].includes(event.status)
            const body = noBody
              ? null
              : new ReadableStream<Uint8Array>({
                  start(controller) {
                    stream = controller
                  },
                  cancel() {
                    if (finished) return
                    finished = true
                    const cancelling = op.abort(new DOMException('The operation was aborted.', 'AbortError'))
                    cleanup()
                    return cancelling
                  },
                })
            const response = new Response(body, {
              status: event.status,
              statusText: event.statusText,
              headers: event.headers,
            })
            Object.defineProperty(response, 'url', { value: event.url })
            completion.channel = 'response'
            result.resolve(response)
          } else if (event.type === 'end' && completion.channel === 'response') {
            completion.channel = 'ended'
            finished = true
            stream?.close()
            cleanup()
          } else {
            throw new ChatGPTError('invalid_response')
          }
        } catch {
          fail(new ChatGPTError('invalid_response'))
        }
      }

      op.signal.addEventListener('abort', aborted, { once: true })
      void (async () => {
        try {
          op.check()
          const body = await readBody(req, op)
          const { api, requestId } = await op.wait(op.prepare('fetch'))
          op.check()
          channel = new api.Channel<FetchEvent>(receive)
          const args = {
            requestId,
            accountId: selectedAccountId,
            request: { url: req.url, method: req.method, headers: Array.from(req.headers.entries()) },
            channel,
          }
          await api
            .invoke<void>('plugin:gau-chatgpt|chatgpt_fetch', new Uint8Array(body), {
              // The body goes as raw bytes, so the other arguments travel in a header, which must be ASCII.
              headers: {
                'gau-chatgpt-fetch': JSON.stringify(args).replace(
                  /[\u007f-\uffff]/g,
                  (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
                ),
              },
            })
            .then(
              () => {
                completion.native = 'fulfilled'
              },
              (error: unknown) => {
                completion.native = 'rejected'
                throw error
              },
            )
          if (!finished && completion.native === 'fulfilled') {
            // IPC replies and Channel messages have independent delivery order. Only bound the
            // final delivery window after Rust has finished, never a live stream.
            completionTimeout = globalThis.setTimeout(
              () => fail(new ChatGPTError('invalid_response')),
              CHANNEL_COMPLETION_TIMEOUT_MS,
            )
          }
        } catch (error) {
          // An end event already closed the body and released this operation. Still consume a
          // later command rejection, but do not try to resurrect or error that completed body.
          if (completion.channel !== 'ended') fail(op.error ?? nativeError(error))
        }
      })()
      return result.promise
    }
  }

  return {
    async signIn(options = {}) {
      const { accountId: selectedAccountId, prompt, signal } = options
      if (selectedAccountId !== undefined) accountId(selectedAccountId)
      const op = operation(signal)
      try {
        const { api, requestId } = await op.wait(op.prepare('signIn'))
        op.check()
        return account(
          await op.wait(
            api.invoke('plugin:gau-chatgpt|chatgpt_sign_in', {
              requestId,
              options: {
                ...(selectedAccountId === undefined ? {} : { accountId: selectedAccountId }),
                ...(prompt === undefined ? {} : { prompt }),
              },
            }),
          ),
        )
      } catch (error) {
        throw op.error ?? nativeError(error)
      } finally {
        op.finish()
      }
    },
    listAccounts: () =>
      request('plugin:gau-chatgpt|chatgpt_list_accounts', undefined, (value) => {
        if (!Array.isArray(value)) throw new ChatGPTError('invalid_response')
        return value.map(account)
      }),
    async signOut(selectedAccountId) {
      accountId(selectedAccountId)
      return request('plugin:gau-chatgpt|chatgpt_sign_out', { accountId: selectedAccountId }, (value) => {
        if (!value || typeof value !== 'object' || !('account' in value) || !('revocation' in value))
          throw new ChatGPTError('invalid_response')
        if (typeof value.revocation !== 'string' || !['revoked', 'not-attempted', 'failed'].includes(value.revocation))
          throw new ChatGPTError('invalid_response')
        return { account: account(value.account), revocation: value.revocation as ChatGPTSignOutResult['revocation'] }
      })
    },
    reset: () => request('plugin:gau-chatgpt|chatgpt_reset', undefined, () => undefined),
    createFetch,
    close() {
      if (closing) return closing
      closed = true
      closing = Promise.all([...pending].map((op) => op.abort(new ChatGPTError('client_closed')))).then(ignoreEvent)
      return closing
    },
  }
}

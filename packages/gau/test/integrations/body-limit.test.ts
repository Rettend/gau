import { describe, expect, it, vi } from 'vite-plus/test'
import { createAuth, createHandler } from '../../src'
import { MemoryAdapter } from '../../src/adapters/memory'
import { Email } from '../../src/email'
import { impersonation } from '../../src/plugins/impersonation'
import { roles } from '../../src/plugins/roles'

const origin = 'https://app.test'

async function setup() {
  const send = vi.fn(async () => {})
  const auth = createAuth({
    adapter: MemoryAdapter(),
    baseURL: origin,
    providers: [Email({ from: 'auth@app.test', send, rateLimit: { total: 100 } })],
    jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' },
    plugins: [roles(), impersonation()],
  })
  const user = await auth.adapter.createUser({ role: 'admin' })
  const session = await auth.issueSession(user.id)
  const handler = createHandler(auth)
  const post = (path: string, body: BodyInit, headers?: HeadersInit) => {
    const init = new Headers(headers)
    init.set('Origin', origin)
    if (!init.has('Content-Type')) init.set('Content-Type', 'application/json')
    init.set('Cookie', session.cookie.split(';', 1)[0]!)
    return handler(new Request(`${origin}/api/auth/${path}`, {
      method: 'POST', body, headers: init, duplex: 'half',
    } as RequestInit))
  }
  return { post, send, verification: auth.adapter.verification }
}

describe.each(['email', 'token', 'impersonation/start'])('%s body limit', (route) => {
  it('rejects an oversized declared length before reading', async () => {
    const { post, send } = await setup()
    const pull = vi.fn((controller: ReadableStreamDefaultController) => controller.close())
    const body = new ReadableStream({ pull }, { highWaterMark: 0 })
    const response = await post(route, body, { 'Content-Length': '4097' })
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } })
    expect(pull).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('counts bytes without Content-Length and cancels the stream at the limit', async () => {
    const { post, send } = await setup()
    const chunk = new TextEncoder().encode('é'.repeat(1500))
    let reads = 0
    const cancel = vi.fn()
    const body = new ReadableStream({
      pull(controller) {
        if (++reads > 2) controller.close()
        else controller.enqueue(chunk)
      },
      cancel,
    }, { highWaterMark: 0 })
    const response = await post(route, body)
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } })
    expect(reads).toBe(2)
    expect(cancel).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
  })
})

it('returns the same JSON error for an oversized email link confirmation form', async () => {
  const { post } = await setup()
  const response = await post('callback/email', new URLSearchParams({ token: 'a'.repeat(4096) }), {
    'Content-Type': 'application/x-www-form-urlencoded',
    'Sec-Fetch-Mode': 'navigate',
    Accept: 'text/html',
  })
  expect(response.status).toBe(413)
  expect(await response.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } })
})

it.each(['a'.repeat(42), 'a'.repeat(129), `${'a'.repeat(42)}!`])('rejects a noncompliant PKCE verifier before looking up the code (%j)', async (codeVerifier) => {
  const { post, verification } = await setup()
  const lookup = vi.spyOn(verification, 'get')
  const response = await post('token', JSON.stringify({ code: 'a'.repeat(43), codeVerifier }))
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ error: { code: 'CODE_VERIFIER_INVALID' } })
  expect(lookup).not.toHaveBeenCalled()
})

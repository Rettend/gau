import type { Auth } from '../../src/core/createAuth'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { ErrorCodes, ErrorMessages, GauError } from '../../src/core/errors'
import { createHandler } from '../../src/core/handler'
import { toClientSession } from '../../src'
import { bindOAuthCallback, mockProvider, readPageRedirect, setup, STATE } from '../handler'

describe('createHandler', () => {
  let auth: Auth
  let handler: ReturnType<typeof createHandler>

  function configure(options?: Parameters<typeof setup>[0]) {
    ({ auth } = setup(options))
    handler = createHandler(auth)
  }

  beforeEach(() => configure())

  it.each([
    ['GET', '/outside', {}, undefined, 404, ErrorCodes.NOT_FOUND],
    ['GET', '/api/auth/a/b', { Accept: 'application/json' }, undefined, 404, ErrorCodes.NOT_FOUND],
    ['GET', '/api/auth/jwks', { Accept: 'application/json' }, undefined, 404, ErrorCodes.NOT_FOUND],
    ['GET', '/api/auth/session/other', { Accept: 'application/json' }, undefined, 404, ErrorCodes.NOT_FOUND],
    ['GET', '/api/auth/link/mock/other', { Accept: 'application/json' }, undefined, 404, ErrorCodes.NOT_FOUND],
    ['PUT', '/api/auth/mock', {}, undefined, 405, ErrorCodes.METHOD_NOT_ALLOWED],
    ['POST', '/api/auth/signout', { Origin: 'https://untrusted.example' }, undefined, 403, ErrorCodes.FORBIDDEN],
    ['POST', '/api/auth/signout?everywhere=true', { Origin: 'http://localhost' }, undefined, 401, ErrorCodes.UNAUTHORIZED],
    ['POST', '/api/auth/unlink/mock', { Origin: 'http://localhost' }, undefined, 401, ErrorCodes.UNAUTHORIZED],
    ['POST', '/api/auth/token', { Origin: 'http://localhost', 'Content-Type': 'application/json' }, '{', 400, ErrorCodes.INVALID_REQUEST, 'Invalid JSON body'],
    ['POST', '/api/auth/email', { Origin: 'http://localhost' }, '{}', 400, ErrorCodes.PROVIDER_NOT_FOUND],
    ['GET', '/api/auth/callback/email', { Accept: 'application/json' }, undefined, 400, ErrorCodes.PROVIDER_NOT_FOUND],
    ['GET', '/api/auth/unknown', { Accept: 'application/problem+json' }, undefined, 400, ErrorCodes.PROVIDER_NOT_FOUND],
    [
      'GET',
      '/api/auth/link/mock',
      { Authorization: 'bEaReR invalid' },
      undefined,
      401,
      ErrorCodes.UNAUTHORIZED,
      'Sign in and try again.',
    ],
    [
      'GET',
      '/api/auth/link/mock?redirect=false',
      {},
      undefined,
      401,
      ErrorCodes.UNAUTHORIZED,
      'Sign in and try again.',
    ],
    ['GET', '/api/auth/session', { Authorization: 'Bearer invalid' }, undefined, 401, ErrorCodes.SESSION_INVALID],
    [
      'GET',
      '/api/auth/callback/mock?error=private-provider-response',
      { Accept: 'application/json' },
      undefined,
      400,
      ErrorCodes.TOKEN_INVALID,
      'The provider could not complete the sign-in.',
    ],
    [
      'GET',
      '/api/auth/callback/mock?code=invalid',
      { 'Content-Type': 'application/json' },
      undefined,
      403,
      ErrorCodes.CSRF_INVALID,
      'This request is no longer valid. Go back and try again.',
    ],
  ] as const)(
    'returns an error envelope for %s %s',
    async (method, path, headers, body, status, code, message?: string) => {
      const response = await handler(
        new Request(`http://localhost${path}`, { method, headers: headers as HeadersInit, body }),
      )
      expect(response.status).toBe(status)
      expect(response.headers.get('Content-Type')).toContain('application/json')
      expect(response.headers.get('Cache-Control')).toContain('no-store')
      expect(await response.json()).toEqual({
        error: { code, message: message ?? ErrorMessages[code] },
        ...(path === '/api/auth/session' && toClientSession(null, auth)),
      })
    },
  )

  it.each(['application/json', 'text/html'])('keeps a provider error and its cause private for %s', async (accept) => {
    const cause = new GauError(ErrorCodes.TOKEN_INVALID, 'private provider response', { cause: new Error('private cause') })
    const onError = vi.fn()
    configure({ hooks: { onError } })
    mockProvider.validateCallback.mockRejectedValueOnce(cause)
    const request = new Request(`http://localhost/api/auth/callback/mock?code=code&state=${STATE}`, {
      headers: { Accept: accept },
    })
    await bindOAuthCallback(auth, request, { state: STATE })
    const response = await handler(request)
    const body = await response.text()
    expect(response.status).toBe(400)
    expect(response.headers.get('Content-Type')).toContain(accept)
    expect(body).not.toMatch(/private|stack/)
    if (accept === 'application/json')
      expect(JSON.parse(body)).toEqual({ error: { code: 'TOKEN_INVALID', message: 'The provider could not complete the sign-in.' } })
    else
      expect(body).toContain('The provider could not complete the sign-in.')
    expect(onError).toHaveBeenCalledWith({ error: expect.objectContaining({ cause }), request })
  })

  it('logs a refused request only when it has a cause', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await handler(new Request('http://localhost/api/auth/a/b'))
    expect(log).not.toHaveBeenCalled()

    mockProvider.validateCallback.mockRejectedValueOnce(
      new Error('Token request failed', { cause: new Error('invalid_client') }),
    )
    const request = new Request(`http://localhost/api/auth/callback/mock?code=secret-code&state=${STATE}`)
    await bindOAuthCallback(auth, request, { state: STATE })
    expect((await handler(request)).status).toBe(400)
    expect(log).toHaveBeenCalledExactlyOnceWith('Gau error TOKEN_INVALID: The provider could not complete the sign-in.', 'Error: invalid_client')
  })

  it('does not expose diagnostics discovered during a request', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { token } = await auth.issueSession((await auth.adapter.createUser({})).id)
    vi.spyOn(auth.adapter, 'getUserAndAccounts').mockRejectedValueOnce(new Error('private database host'))
    const response = await handler(
      new Request('http://localhost/api/auth/session', {
        headers: { Authorization: `Bearer ${token}` },
      }),
    )
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: {
        code: 'SESSION_VALIDATION_FAILED',
        message: 'Failed to validate session',
      },
    })
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'Gau error SESSION_VALIDATION_FAILED: Failed to validate session',
      'Error: private database host',
    )
  })

  it('keeps unexpected failures available to onError without logging query parameters or hook errors', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const cause = new Error('Failed query: ... params: secret-token', { cause: new Error('no such table: Users') })
    vi.spyOn(auth, 'validateSession').mockRejectedValue(cause)
    const request = new Request('http://localhost/api/auth/signout?everywhere=true', {
      method: 'POST', headers: { Origin: 'http://localhost', Authorization: 'Bearer secret-token' },
    })
    const response = await handler(request)
    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('secret-token')
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'Gau error INTERNAL_ERROR: An unexpected error occurred',
      'Error: no such table: Users',
    )

    log.mockClear()
    configure({ development: true })
    vi.spyOn(auth, 'validateSession').mockRejectedValue(cause)
    await handler(request)
    expect(log).toHaveBeenCalledExactlyOnceWith('Gau error INTERNAL_ERROR: An unexpected error occurred', cause)

    log.mockClear()
    const onError = vi.fn(() => { throw new Error('secret-hook-error') })
    configure({ hooks: { onError } })
    vi.spyOn(auth, 'validateSession').mockRejectedValue(cause)
    expect((await handler(request)).status).toBe(500)
    expect(onError).toHaveBeenCalledExactlyOnceWith({
      error: expect.objectContaining({ code: ErrorCodes.INTERNAL_ERROR, cause }), request,
    })
    expect(log).toHaveBeenCalledExactlyOnceWith('Gau onError hook failed while handling', ErrorCodes.INTERNAL_ERROR)
  })

  it('logs only the failed action when sign-out observers and error reporting throw', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    configure({
      hooks: {
        onSignOut: () => { throw new Error('private observer failure') },
        onError: ({ error }) => {
          error.message = 'private diagnostic'
          throw new Error('private hook failure')
        },
      },
    })
    const response = await handler(new Request('http://localhost/api/auth/signout', {
      method: 'POST', headers: { Origin: 'http://localhost' },
    }))
    expect(response.status).toBe(200)
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'Gau error AUTH_HOOK_FAILED: The sign-out observer failed.',
      'Error: private observer failure',
    )
  })

  it('rejects an unknown provider before issuing a bearer handoff', async () => {
    const user = await auth.adapter.createUser({ name: 'Test User' })
    const token = (await auth.issueSession(user.id)).token
    const url = new URL('http://localhost/api/auth/link/missing')
    url.searchParams.set('redirect', 'false')
    const response = await handler(new Request(url, { headers: { Authorization: `Bearer ${token}` } }))
    expect(response.status).toBe(400)
    const code = ErrorCodes.PROVIDER_NOT_FOUND
    expect(await response.json()).toEqual({ error: { code, message: ErrorMessages[code] } })
  })

  it('keeps custom redirects browser-only, including HTML email confirmation failures', async () => {
    configure({ errorRedirect: '/error' })
    const url = 'http://localhost/api/auth/callback/email'
    const api = await handler(new Request(url, {
      method: 'POST', body: '{}', headers: { Origin: 'http://localhost', 'Content-Type': 'application/json', Accept: 'text/html' },
    }))
    expect(api.status).toBe(400)
    expect(await api.json()).toEqual({ error: { code: 'PROVIDER_NOT_FOUND', message: 'Provider not found' } })
    const form = await handler(
      new Request(url, {
        method: 'POST',
        body: 'challengeId=x',
        headers: { Origin: 'http://localhost', Accept: 'text/html' },
      }),
    )
    expect(readPageRedirect(await form.text())).toContain('/error?code=PROVIDER_NOT_FOUND')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('routing', () => {
    it('should return 404 for unknown paths', async () => {
      const request = new Request('http://localhost/api/auth/a/b/c')
      const response = await handler(request)
      expect(response.status).toBe(404)
    })

    it('should return 404 for unknown actions', async () => {
      const request = new Request('http://localhost/api/auth/mock/unknown')
      const response = await handler(request)
      expect(response.status).toBe(404)
    })

    it('should return 404 for requests without action', async () => {
      const request = new Request('http://localhost/api/auth/')
      const response = await handler(request)
      expect(response.status).toBe(404)
    })

    it('accepts a trailing slash', async () => {
      const response = await handler(new Request('http://localhost/api/auth/session/'))
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ user: null })
    })

    it('should return 405 for wrong method', async () => {
      const request = new Request('http://localhost/api/auth/mock', { method: 'PUT' })
      const response = await handler(request)
      expect(response.status).toBe(405)
    })

    it('should handle OPTIONS requests for CORS preflight', async () => {
      configure({ development: true })
      const request = new Request('http://localhost/api/auth/mock', {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost:3000' },
      })
      const response = await handler(request)
      expect(response.status).toBe(204)
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:3000')
      expect(response.headers.get('Access-Control-Allow-Methods')).toContain('POST')
    })

    it('should return 403 for POST requests from untrusted origins', async () => {
      const request = new Request('http://localhost/api/auth/signout', {
        method: 'POST',
        headers: { Origin: 'https://untrusted.com' },
      })
      const response = await handler(request)
      expect(response.status).toBe(403)
    })

    it('should allow POST requests from trusted origins', async () => {
      const request = new Request('http://localhost/api/auth/signout', {
        method: 'POST',
        headers: { Origin: 'https://trusted.app.com' },
      })
      const response = await handler(request)
      expect(response.status).toBe(200)
    })

    it('should return 400 if provider is not found during sign-in', async () => {
      const request = new Request('http://localhost/api/auth/unknown-provider')
      const response = await handler(request)
      expect(response.status).toBe(400)
      expect(response.headers.get('Content-Type')).toContain('text/html')
      const text = await response.text()
      expect(text).toContain('Provider not found')
    })
  })

  it.each([
    ['http://localhost:3000', 200],
    ['http://127.0.0.1:3000', 200],
    ['http://[::1]:3000', 200],
    ['https://localhost.evil.example', 403],
    ['https://127.0.0.1.evil.example', 403],
  ] as const)('checks the exact loopback hostname in development: %s', async (origin, status) => {
    configure({ development: true })
    const response = await handler(new Request('https://app.example/api/auth/signout', {
      method: 'POST',
      headers: { Origin: origin },
    }))
    expect(response.status).toBe(status)
  })

  it.each([
    ['unknown-provider', 400, false],
    ['link/mock', 401, false],
    ['callback/mock', 400, false],
    [`callback/mock?code=c&state=${STATE}`, 200, true],
    [`callback/mock?code=c&state=${STATE.slice(0, -1)}x`, 403, false],
  ] as const)('secures HTML from /%s', async (path, status, hasScript) => {
    const request = new Request(`http://localhost/api/auth/${path}`)
    if (path.startsWith('callback/mock?'))
      await bindOAuthCallback(auth, request, { state: STATE, clientChallenge: 'a'.repeat(43) })
    const response = await handler(request)
    expect(response.status).toBe(status)
    expect(response.headers.get('Content-Type')).toContain('text/html')
    expect(response.headers.get('Referrer-Policy')).toBe('same-origin')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const csp = response.headers.get('Content-Security-Policy')
    expect(csp).toContain("default-src 'none'; script-src 'sha256-")
    expect(csp).toContain("base-uri 'none'; frame-ancestors 'none'")
    expect(csp?.match(/script-src/g)).toHaveLength(1)
    const script = (await response.text()).match(/<script>([\s\S]*?)<\/script>/)?.[1]
    if (hasScript) {
      expect(script).toBeTruthy()
      const hash = createHash('sha256').update(script!).digest('base64')
      expect(csp).toContain(`script-src 'sha256-${hash}'`)
    }
    else {
      expect(script).toBeUndefined()
    }
  })

  it('keeps a hook response with immutable headers out of caches', async () => {
    const page = Response.redirect('https://app.example/error')
    expect(() => page.headers.set('x', 'y')).toThrow()
    configure({ hooks: { onError: () => page } })
    const response = await handler(new Request('http://localhost/api/auth/unknown-provider'))
    expect(response.headers.get('Location')).toBe('https://app.example/error')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  it('leaves the page policy of an app-made error page alone', async () => {
    configure({
      hooks: {
        onError: () => new Response('<p>Custom error</p>', {
          status: 400,
          headers: { 'Content-Type': 'Text/HTML; charset=utf-8', 'Content-Security-Policy': "script-src 'none'" },
        }),
      },
    })
    const response = await handler(new Request('http://localhost/api/auth/unknown-provider'))
    expect(response.status).toBe(400)
    expect(response.headers.get('Content-Security-Policy')).toBe("script-src 'none'")
    expect(response.headers.has('Referrer-Policy')).toBe(false)
  })
})

import { describe, expect, it } from 'vite-plus/test'
import {
  createErrorRedirectUrl,
  ErrorCodes,
  ErrorMessages,
  ErrorStatuses,
  GauError,
  handleError,
  isUserFacingRequest,
} from '../../src/core/errors'
import { setup } from '../handler'

describe('gauError', () => {
  describe('constructor', () => {
    it('should create error with just error code (using defaults)', () => {
      const error = new GauError(ErrorCodes.CSRF_INVALID)

      expect(error.code).toBe('CSRF_INVALID')
      expect(error.message).toBe('Invalid CSRF token')
      expect(error.status).toBe(403)
      expect(error.name).toBe('GauError')
    })

    it('should use default status from ErrorStatuses', () => {
      expect(new GauError(ErrorCodes.UNAUTHORIZED).status).toBe(401)
      expect(new GauError(ErrorCodes.NOT_FOUND).status).toBe(404)
      expect(new GauError(ErrorCodes.INTERNAL_ERROR).status).toBe(500)
    })

    it('should default to 400 for codes without explicit status', () => {
      expect(new GauError(ErrorCodes.PKCE_MISSING).status).toBe(400)
      expect(new GauError(ErrorCodes.INVALID_REQUEST).status).toBe(400)
    })

    it('should accept options as second argument', () => {
      const error = new GauError(ErrorCodes.CSRF_INVALID, {
        redirectUrl: '/login',
      })

      expect(error.message).toBe('Invalid CSRF token')
      expect(error.redirectUrl).toBe('/login')
    })

    it('should accept custom message as second argument', () => {
      const error = new GauError(ErrorCodes.PROVIDER_NOT_FOUND, 'GitHub not configured')

      expect(error.message).toBe('GitHub not configured')
      expect(error.status).toBe(400)
    })

    it('should accept custom message with options', () => {
      const cause = new Error('DB error')
      const error = new GauError(ErrorCodes.USER_CREATE_FAILED, 'Failed to create test user', {
        cause,
        redirectUrl: '/error',
      })

      expect(error.message).toBe('Failed to create test user')
      expect(error.status).toBe(500)
      expect(error.cause).toBe(cause)
      expect(error.redirectUrl).toBe('/error')
    })

    it('should allow overriding default status', () => {
      const error = new GauError(ErrorCodes.CSRF_INVALID, { status: 418 })
      expect(error.status).toBe(418)
    })
  })

  describe('toJSON', () => {
    it('should serialize to JSON correctly', () => {
      const error = new GauError(ErrorCodes.UNAUTHORIZED)
      const json = error.toJSON()

      expect(json).toEqual({
        error: { message: 'Unauthorized', code: 'UNAUTHORIZED' },
      })
    })

    it('omits the redirect, cause, and stack', () => {
      const error = new GauError(ErrorCodes.CSRF_INVALID, { redirectUrl: '/login', cause: new Error('private') })
      const json = error.toJSON()

      expect(json).toEqual({
        error: { message: 'Invalid CSRF token', code: 'CSRF_INVALID' },
      })
    })
  })
})

describe('errorCodes', () => {
  it('should have all codes matching ErrorMessages keys', () => {
    const messageKeys = Object.keys(ErrorMessages)
    const codeKeys = Object.keys(ErrorCodes)

    expect(codeKeys).toEqual(messageKeys)
  })

  it('should map each code to itself', () => {
    expect(ErrorCodes.CSRF_INVALID).toBe('CSRF_INVALID')
    expect(ErrorCodes.UNAUTHORIZED).toBe('UNAUTHORIZED')
    expect(ErrorCodes.NOT_FOUND).toBe('NOT_FOUND')
  })
})

describe('errorStatuses', () => {
  it('should have correct status codes for common errors', () => {
    expect(ErrorStatuses.UNAUTHORIZED).toBe(401)
    expect(ErrorStatuses.FORBIDDEN).toBe(403)
    expect(ErrorStatuses.NOT_FOUND).toBe(404)
    expect(ErrorStatuses.METHOD_NOT_ALLOWED).toBe(405)
    expect(ErrorStatuses.INTERNAL_ERROR).toBe(500)
  })
})

describe('createErrorRedirectUrl', () => {
  it('should create redirect URL with query params', () => {
    const error = new GauError(ErrorCodes.CSRF_INVALID)
    const url = createErrorRedirectUrl('/auth/error', error)

    expect(url).toBe('/auth/error?code=CSRF_INVALID&message=Invalid+CSRF+token&status=403')
  })

  it('should include redirect param if set', () => {
    const error = new GauError(ErrorCodes.UNAUTHORIZED, { redirectUrl: '/dashboard' })
    const url = createErrorRedirectUrl('/auth/error', error)

    expect(url).toContain('redirect=%2Fdashboard')
  })

  it('allows an explicitly trusted absolute error page and preserves its fragment', () => {
    const error = new GauError(ErrorCodes.UNAUTHORIZED, { redirectUrl: '/dashboard' })
    const url = new URL(createErrorRedirectUrl('https://trusted.example/error#detail', error, 'https://app.example', {
      trustedOrigins: ['https://trusted.example'],
    }))
    expect(url.origin).toBe('https://trusted.example')
    expect(url.hash).toBe('#detail')
    expect(url.searchParams.get('redirect')).toBe('/dashboard')
  })

  it.each(['https://app.example//evil.example', '/.//evil.example', '//evil.example', 'javascript:alert(1)'])(
    'falls back to root for an unsafe error page destination: %s',
    (destination) => {
      const error = new GauError(ErrorCodes.UNAUTHORIZED)
      expect(createErrorRedirectUrl(destination, error, 'https://app.example')).toBe('/')
    },
  )

  it('validates the error return target and strips preconfigured redirect parameters', () => {
    const base = '/auth/error?redirect=javascript%3Aalert%281%29&other=keep'
    const unsafe = new GauError(ErrorCodes.CSRF_INVALID, { redirectUrl: '//evil.example' })
    const missing = new GauError(ErrorCodes.CSRF_INVALID)
    const getParams = (error: GauError) => new URL(createErrorRedirectUrl(base, error), 'https://app.example').searchParams
    expect(getParams(unsafe).get('redirect')).toBe('/')
    expect(getParams(missing).has('redirect')).toBe(false)
    expect(getParams(missing).get('other')).toBe('keep')
  })
})

describe('isUserFacingRequest', () => {
  const basePath = '/api/auth'

  it('should return true for sign-in routes', () => {
    const request = new Request('http://localhost/api/auth/github', { method: 'GET' })
    expect(isUserFacingRequest(request, basePath)).toBe(true)
  })

  it('should return true for callback routes', () => {
    const request = new Request('http://localhost/api/auth/callback/github', { method: 'GET' })
    expect(isUserFacingRequest(request, basePath)).toBe(true)
  })

  it('should return true for link routes', () => {
    const request = new Request('http://localhost/api/auth/link/github', { method: 'GET' })
    expect(isUserFacingRequest(request, basePath)).toBe(true)
  })

  it('should return false for session route', () => {
    const request = new Request('http://localhost/api/auth/session', { method: 'GET' })
    expect(isUserFacingRequest(request, basePath)).toBe(false)
  })

  it.each([
    ['text/html,application/xhtml+xml;q=0.9,*/*;q=0.8', undefined, true],
    ['*/*', undefined, false],
    ['*/*', 'navigate', true],
    ['application/json', undefined, false],
  ])('decides by Accept %s and Sec-Fetch-Mode %s', (accept, mode, expected) => {
    const headers = new Headers({ Accept: accept })
    if (mode) headers.set('Sec-Fetch-Mode', mode)
    const request = { method: 'GET', url: 'http://localhost/api/auth/github', headers } as Request
    expect(isUserFacingRequest(request, basePath)).toBe(expected)
  })

  it.each([
    ['/signout', false],
    ['/email', false],
    ['/link/email', false],
    ['/unlink/github', false],
    ['/callback/email', true],
    ['/link/github', true],
  ])('decides whether POST %s is a form on a page', (path, expected) => {
    const request = new Request(`http://localhost/api/auth${path}`, { method: 'POST' })
    expect(isUserFacingRequest(request, basePath)).toBe(expected)
  })
})

describe('handleError', () => {
  it('should return JSON for API requests', async () => {
    const error = new GauError(ErrorCodes.UNAUTHORIZED)
    const request = new Request('http://localhost/api/auth/session', { method: 'GET' })

    const response = await handleError({ error, request }, setup().auth)

    expect(response.status).toBe(401)
    expect(response.headers.get('Content-Type')).toContain('application/json')

    const body = await response.json()
    expect(body).toEqual({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } })
  })

  it('should redirect for user-facing requests when errorRedirect is set', async () => {
    const error = new GauError(ErrorCodes.CSRF_INVALID)
    const request = new Request('http://localhost/api/auth/callback/github', { method: 'GET' })

    const { auth } = setup({ errorRedirect: '/auth/error' })
    const response = await handleError({ error, request }, auth)

    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toContain('/auth/error?code=CSRF_INVALID')
  })

  it('should render HTML for user-facing requests without errorRedirect', async () => {
    const error = new GauError(ErrorCodes.CSRF_INVALID)
    const request = new Request('http://localhost/api/auth/github', { method: 'GET' })

    const response = await handleError({ error, request }, setup().auth)

    expect(response.status).toBe(403)
    expect(response.headers.get('Content-Type')).toContain('text/html')

    const body = await response.text()
    expect(body).toContain('Invalid CSRF token')
    expect(body).toContain('CSRF_INVALID')
  })

  it('should use a custom onError response for a browser navigation', async () => {
    const error = new GauError(ErrorCodes.UNAUTHORIZED)
    const request = new Request('http://localhost/api/auth/link/github', { method: 'GET' })

    const customResponse = new Response('Custom error', { status: 418 })
    const { auth } = setup({ hooks: { onError: () => customResponse } })
    const response = await handleError({ error, request }, auth)

    expect(response).toBe(customResponse)
    expect(response.status).toBe(418)
  })

  it('should fall back to default handling if onError returns undefined', async () => {
    const error = new GauError(ErrorCodes.UNAUTHORIZED)
    const request = new Request('http://localhost/api/auth/session', { method: 'GET' })

    const { auth } = setup({ hooks: { onError: () => undefined } })
    const response = await handleError({ error, request }, auth)

    expect(response.status).toBe(401)
    const body = await response.json()
    expect(body.error.code).toBe('UNAUTHORIZED')
  })

  it('gives custom error handlers a safe redirect target and keeps API responses uniform', async () => {
    const error = new GauError(ErrorCodes.UNAUTHORIZED, { redirectUrl: 'javascript:alert(1)' })
    const request = new Request('http://localhost/api/auth/session')
    let value: string | undefined
    const { auth } = setup({
      hooks: {
        onError: ({ error }) => {
          value = error.redirectUrl
          return new Response('private content', { status: 418 })
        },
      },
    })
    const response = await handleError({ error, request }, auth)
    expect(value).toBe('/')
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } })
  })
})

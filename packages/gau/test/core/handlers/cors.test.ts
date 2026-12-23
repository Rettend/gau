import { describe, expect, it } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters/memory'
import { createAuth } from '../../../src/core/createAuth'
import { createHandler } from '../../../src/core/handler'
import { handlePreflight, setCorsHeaders } from '../../../src/core/handlers/cors'
import { GitHub } from '../../../src/oauth'

function makeAuth(options: any = {}) {
  return createAuth({
    adapter: MemoryAdapter(),
    providers: [GitHub({ clientId: 'id', clientSecret: 'secret' })],
    jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' },
    ...options,
  })
}

describe('cors handler & configuration', () => {
  describe('preflight and header helpers (default config)', () => {
    const auth = makeAuth()

    it('returns a preflight response without access headers for an unknown origin', () => {
      const req = new Request('https://app.local/api/auth/github', { method: 'OPTIONS', headers: { Origin: 'https://frontend.local' } })
      const res = handlePreflight(req, auth)
      expect(res.status).toBe(204)
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull()
      expect(res.headers.get('Access-Control-Allow-Credentials')).toBeNull()
      expect(res.headers.get('Vary')).toBe('Origin')
    })

    it('does not reflect unknown origins and preserves existing Vary values', () => {
      const req = new Request('https://app.local/api/auth/github', { headers: { Origin: 'https://frontend.local' } })
      const headers = new Headers({ Vary: 'Accept-Encoding' })
      setCorsHeaders(headers, req, auth)
      expect(headers.get('Access-Control-Allow-Origin')).toBeNull()
      expect(headers.get('Access-Control-Allow-Credentials')).toBeNull()
      expect(headers.get('Vary')).toBe('Accept-Encoding, Origin')
    })
  })

  describe('configuration via createAuth', () => {
    it.each([
      ['https://app.test', 200],
      ['http://app.test', 403],
      ['https://frontend.test:8443', 200],
      ['http://frontend.test:8443', 403],
      ['https://frontend.test', 403],
      ['https://frontend.test:8443/path', 403],
      ['http://tauri.localhost', 200],
      ['tauri://localhost', 200],
      ['http://tauri.localhost:8443', 403],
    ] as const)('checks the complete POST origin: %s', async (origin, status) => {
      const auth = makeAuth({
        baseURL: 'https://app.test',
        trustedOrigins: ['https://frontend.test:8443', 'http://tauri.localhost', 'tauri://localhost'],
      })
      const response = await createHandler(auth)(new Request('http://app.test/api/auth/signout', {
        method: 'POST', headers: { Origin: origin },
      }))
      expect(response.status).toBe(status)
    })

    it('uses only the exact configured baseURL origin when the host is not otherwise trusted', async () => {
      const handler = createHandler(makeAuth({ baseURL: 'http://app.test' }))
      const request = (origin: string) => new Request('https://app.test/api/auth/signout', {
        method: 'POST', headers: { Origin: origin },
      })
      expect((await handler(request('http://app.test'))).status).toBe(200)
      expect((await handler(request('https://app.test'))).status).toBe(403)
    })

    it.each(['localhost', '127.0.0.1', '[::1]'])('auto-trusts HTTP on %s in development only', async (host) => {
      const auth = makeAuth({ baseURL: 'https://app.test' })
      const request = new Request('https://app.test/api/auth/signout', {
        method: 'POST', headers: { Origin: `http://${host}:1234` },
      })
      expect((await createHandler(auth)(request)).status).toBe(403)
      const dev = makeAuth({ baseURL: 'https://app.test', development: true })
      expect((await createHandler(dev)(request)).status).toBe(200)
    })

    it('disables CORS when cors=false', async () => {
      const auth = makeAuth({ cors: false })
      const handler = createHandler(auth)
      const res = await handler(new Request('https://example.com/api/auth/session', { headers: { Origin: 'https://foo.test' } }))
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull()
    })

    it('adds CORS headers only for trusted origins', async () => {
      const auth = makeAuth({ trustedOrigins: ['https://allowed.test'] })
      const handler = createHandler(auth)
      const allowed = await handler(new Request('https://example.com/api/auth/session', { headers: { Origin: 'https://allowed.test' } }))
      expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://allowed.test')
      const denied = await handler(new Request('https://example.com/api/auth/session', { headers: { Origin: 'https://denied.test' } }))
      expect(denied.headers.get('Access-Control-Allow-Origin')).toBeNull()
    })

    it.each([
      ['https://trusted.test', true],
      ['https://trusted.test:8443', false],
      ['http://trusted.test', false],
      ['https://ported.test:8443', true],
      ['https://ported.test', false],
      ['http://ported.test:8443', false],
      ['https://trusted.test.evil.test', false],
      ['https://example.com', true],
      ['http://localhost:3000', false],
    ] as const)('matches full trusted origins on normal and preflight responses: %s', async (origin, allowed) => {
      const auth = makeAuth({ trustedOrigins: ['https://trusted.test', 'https://ported.test:8443'] })
      const handler = createHandler(auth)
      const responses = await Promise.all(['GET', 'OPTIONS'].map(method => handler(new Request('https://example.com/api/auth/session', {
        method, headers: { oRiGiN: origin },
      }))))
      for (const response of responses) {
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe(allowed ? origin : null)
        expect(response.headers.get('Access-Control-Allow-Credentials')).toBe(allowed ? 'true' : null)
        expect(response.headers.get('Vary')).toBe('Origin')
      }
    })

    it.each([
      ['http://localhost:3001', true],
      ['http://127.0.0.1:4002', true],
      ['http://localhost.evil.test:3001', false],
      ['https://localhost:3001', false],
    ] as const)('only auto-trusts the documented local HTTP origins in development: %s', async (origin, allowed) => {
      const auth = makeAuth({ development: true })
      const response = await createHandler(auth)(new Request('https://example.com/api/auth/session', { headers: { Origin: origin } }))
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(allowed ? origin : null)
    })
  })

  describe('cors extended scenarios', () => {
    it('rejects wildcard and host-only trusted origins', () => {
      expect(() => makeAuth({ trustedOrigins: ['https://foo.test', '*'] })).toThrow('full origins')
      expect(() => makeAuth({ trustedOrigins: ['allowed.test'] })).toThrow('full origins')
    })

    it('supports an explicit Tauri WebView origin without allowing opaque origins', async () => {
      const auth = makeAuth({ trustedOrigins: ['tauri://localhost'] })
      const handler = createHandler(auth)
      const url = 'https://api.test/api/auth/session'
      for (const origin of ['tauri://localhost', 'tauri://elsewhere', 'null']) {
        const response = await handler(new Request(url, { headers: { Origin: origin } }))
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin === 'tauri://localhost' ? origin : null)
      }
    })

    it('trusts one listed HTTPS origin for the POST origin check, credentialed CORS and redirects', async () => {
      const origin = 'https://front.example'
      const auth = makeAuth({ baseURL: 'https://api.test', trustedOrigins: [origin] })
      const handler = createHandler(auth)
      const post = await handler(new Request('https://api.test/api/auth/signout', { method: 'POST', headers: { Origin: origin } }))
      expect(post.status).toBe(200)
      expect(post.headers.get('Access-Control-Allow-Origin')).toBe(origin)
      expect(post.headers.get('Access-Control-Allow-Credentials')).toBe('true')
      const start = await handler(new Request(`https://api.test/api/auth/github?redirectTo=${encodeURIComponent(`${origin}/done`)}&code_challenge=${'A'.repeat(43)}`))
      expect(start.status).toBe(302)
      expect(new URL(start.headers.get('Location')!).hostname).toBe('github.com')

      const other = 'https://other.example'
      const refused = await handler(new Request('https://api.test/api/auth/signout', { method: 'POST', headers: { Origin: other } }))
      expect(refused.status).toBe(403)
      expect(refused.headers.get('Access-Control-Allow-Origin')).toBeNull()
      const rejected = await handler(new Request(`https://api.test/api/auth/github?redirectTo=${encodeURIComponent(`${other}/done`)}&code_challenge=${'A'.repeat(43)}`))
      expect(rejected.status).toBe(400)
    })

    it.each(['http://tauri.localhost', 'tauri://localhost'])('treats the listed WebView origin %s like the app origin', async (origin) => {
      const auth = makeAuth({ trustedOrigins: [origin], redirectSchemes: [] })
      const handler = createHandler(auth)
      const post = await handler(new Request('https://api.test/api/auth/signout', { method: 'POST', headers: { Origin: origin } }))
      expect(post.status).toBe(200)
      expect(post.headers.get('Access-Control-Allow-Origin')).toBe(origin)
      expect(post.headers.get('Access-Control-Allow-Credentials')).toBe('true')
      const start = await handler(new Request(`https://api.test/api/auth/github?redirectTo=${encodeURIComponent(`${origin}/done`)}&code_challenge=${'A'.repeat(43)}`))
      expect(start.status).toBe(302)
      const unlisted = origin.startsWith('tauri:') ? 'http://tauri.localhost' : 'tauri://localhost'
      const refused = await handler(new Request('https://api.test/api/auth/signout', { method: 'POST', headers: { Origin: unlisted } }))
      expect(refused.status).toBe(403)
      expect(refused.headers.get('Access-Control-Allow-Origin')).toBeNull()
    })

    it('allows the requested headers of a preflight from a trusted origin only', () => {
      const auth = makeAuth({ trustedOrigins: ['https://custom.test'] })
      const preflight = (headers: HeadersInit) =>
        handlePreflight(new Request('https://api.test/api/auth/github', { method: 'OPTIONS', headers }), auth).headers
      const allowed = preflight({
        Origin: 'https://custom.test',
        'Access-Control-Request-Headers': 'authorization, x-trace',
      })
      expect(allowed.get('Access-Control-Allow-Headers')).toBe('authorization, x-trace')
      expect(allowed.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS')
      expect(allowed.get('Access-Control-Allow-Credentials')).toBe('true')
      expect(preflight({ Origin: 'https://custom.test' }).has('Access-Control-Allow-Headers')).toBe(false)
      const refused = preflight({ Origin: 'https://other.test', 'Access-Control-Request-Headers': 'authorization' })
      expect([...refused.keys()]).toEqual(['vary'])
    })

    it('keeps the headers a plugin route exposes', async () => {
      const auth = makeAuth({
        trustedOrigins: ['https://custom.test'],
        plugins: [{ id: 'list', routes: [{
          method: 'GET', path: '/all', handler: () => new Response(null, { headers: { 'Access-Control-Expose-Headers': 'X-Total' } }),
        }] }],
      })
      const response = await createHandler(auth)(new Request('https://api.test/api/auth/list/all', { headers: { Origin: 'https://custom.test' } }))
      expect(response.headers.get('Access-Control-Expose-Headers')).toBe('X-Total, X-Refreshed-Token')
    })

    it('no headers added when Origin header missing', async () => {
      const auth = makeAuth()
      const handler = createHandler(auth)
      const res = await handler(new Request('https://api.test/api/auth/session'))
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull()
    })
  })
})

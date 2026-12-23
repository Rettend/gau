import { describe, expect, it } from 'vite-plus/test'
import { safeRedirect } from '../../src'

describe('safeRedirect', () => {
  it('requires the matching scheme and port for same-origin and trusted-host redirects', () => {
    const policy = { trustedOrigins: ['https://app.example', 'https://frontend.example:8443'] }
    expect(safeRedirect('http://app.example/dashboard', 'https://app.example', policy)).toBe('/')
    expect(safeRedirect('http://frontend.example:8443/dashboard', 'https://app.example', policy)).toBe('/')
    expect(safeRedirect('https://frontend.example/dashboard', 'https://app.example', policy)).toBe('/')
    expect(safeRedirect('https://frontend.example:8443/dashboard', 'https://app.example', policy)).toBe('https://frontend.example:8443/dashboard')
    expect(safeRedirect('http://app.example/dashboard', 'http://app.example', policy)).toBe('http://app.example/dashboard')
  })

  it('accepts listed WebView origins without trusting their other schemes or hosts', () => {
    const policy = { trustedOrigins: ['http://tauri.localhost', 'tauri://localhost'] }
    expect(safeRedirect('http://tauri.localhost/dashboard', 'https://app.example', policy)).toBe('http://tauri.localhost/dashboard')
    expect(safeRedirect('tauri://localhost/dashboard', 'https://app.example', policy)).toBe('tauri://localhost/dashboard')
    expect(safeRedirect('https://tauri.localhost/dashboard', 'https://app.example', policy)).toBe('/')
    expect(safeRedirect('tauri://elsewhere/dashboard', 'https://app.example', policy)).toBe('/')
    expect(safeRedirect('http://tauri.localhost/dashboard', 'https://app.example', { trustedOrigins: ['https://tauri.localhost'] })).toBe('/')
  })

  it.each(['localhost', '127.0.0.1', '[::1]'])('permits a local HTTP redirect to %s in development', (host) => {
    const target = `http://${host}:3000/dashboard`
    expect(safeRedirect(target, 'https://app.example', { development: true })).toBe(target)
    expect(safeRedirect(target, 'https://app.example')).toBe('/')
  })

  const requestUrl = 'https://app.example/api/auth'
  const policy = {
    trustedOrigins: ['https://trusted.example:8443'],
    redirectSchemes: ['myapp:', 'javascript:', 'data:', 'vbscript:', 'blob:', 'file:'],
  }

  it.each([
    ['/a/../settings?next=%2F%2Fexample#section', '/settings?next=%2F%2Fexample#section'],
    ['https://app.example/settings', 'https://app.example/settings'],
    ['https://trusted.example:8443/settings', 'https://trusted.example:8443/settings'],
    ['MYAPP://oauth/callback', 'myapp://oauth/callback'],
  ])('normalizes allowed redirects: %s', (value, expected) => {
    expect(safeRedirect(value, requestUrl, policy)).toBe(expected)
  })

  it.each([
    undefined, 42, 'relative', '//app.example/', '/\\x', '\\\\x', '/.//x', '/%2e//x',
    'https://app.example//x', '/%2f%2fx', '/%252f%252fx', '/%5cx', '/%09/x',
    ' https://app.example/', 'https://app.example/\t', '/\u0085/path', 'https:app.example/settings',
    'https://user:pass@app.example/', 'http://trusted.example/settings', 'https://evil.example/',
    'javascript:alert(1)', 'data:text/html,example', 'vbscript:example', 'blob:https://app.example/x',
    'file:///example', 'other://callback',
  ])('falls back to root for an unsafe redirect: %j', (value) => {
    expect(safeRedirect(value, requestUrl, policy)).toBe('/')
  })

  it('defaults to relative paths without request authority or policy', () => {
    expect(safeRedirect('/dashboard')).toBe('/dashboard')
    expect(safeRedirect('https://app.example/dashboard')).toBe('/')
    expect(safeRedirect('myapp://oauth/callback')).toBe('/')
  })
})

describe('safeRedirect loopback policy (RFC 8252 §7.3)', () => {
  const requestUrl = 'https://app.example/api/auth'

  it.each([
    'http://127.0.0.1:49152/gau/callback',
    'http://127.0.0.1:1/gau/callback?state=client-state',
    'http://127.0.0.1:65535/gau/callback',
    'http://[::1]:49152/gau/callback',
    'http://[::1]:1/gau/callback?state=client-state',
  ])('accepts loopback IP literals with any explicit port when allowLoopbackRedirects is set: %s', (value) => {
    expect(safeRedirect(value, requestUrl, { allowLoopbackRedirects: true })).toBe(new URL(value).href)
  })

  it.each([
    'http://127.0.0.1:49152/gau/callback',
    'http://[::1]:49152/gau/callback',
  ])('rejects loopback redirects without allowLoopbackRedirects: %s', (value) => {
    expect(safeRedirect(value, requestUrl)).toBe('/')
    expect(safeRedirect(value, requestUrl, { trustedOrigins: ['https://trusted.example:8443'] })).toBe('/')
  })

  it.each([
    'http://localhost:123/gau/callback',
    'http://127.0.0.1.evil.example:123/gau/callback',
    'http://user@127.0.0.1:1/gau/callback',
    'http://127.0.0.1/gau/callback',
    'http://[::1]/gau/callback',
    'http://192.168.1.1:123/gau/callback',
    'http://127.0.0.1:123//evil.example',
    'http://127.0.0.1:123/%2f%2fevil.example',
  ])('rejects non-loopback or malformed targets even with allowLoopbackRedirects: %s', (value) => {
    expect(safeRedirect(value, requestUrl, { allowLoopbackRedirects: true })).toBe('/')
  })

  it('does not allow https loopback redirects (allowLoopbackRedirects covers plain http only)', () => {
    expect(safeRedirect('https://127.0.0.1:1/gau/callback', requestUrl, { allowLoopbackRedirects: true })).toBe('/')
    expect(safeRedirect('https://[::1]:1/gau/callback', requestUrl, { allowLoopbackRedirects: true })).toBe('/')
  })

  it('matches the listed scheme for loopback addresses in trustedOrigins without allowLoopbackRedirects', () => {
    expect(safeRedirect('https://127.0.0.1:8080/gau/callback', requestUrl, { trustedOrigins: ['https://127.0.0.1:8080'] }))
      .toBe('https://127.0.0.1:8080/gau/callback')
    expect(safeRedirect('http://127.0.0.1:8080/gau/callback', requestUrl, { trustedOrigins: ['https://127.0.0.1:8080'] })).toBe('/')
    expect(safeRedirect('http://127.0.0.1:8081/gau/callback', requestUrl, { trustedOrigins: ['https://127.0.0.1:8080'] })).toBe('/')
  })
})

import { authInternals } from '../../../src/core/authInternals'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters'
import { createAuth } from '../../../src/core/createAuth'
import { createHandler } from '../../../src/core/handler'
import { ErrorCodes } from '../../../src/core/errors'
import { handleSignIn } from '../../../src/core/handlers/login'
import { issueSessionExchange } from '../../../src/core/handlers/sessionExchange'
import { handleToken } from '../../../src/core/handlers/token'
import { setup } from '../../handler'

const verifier = 'desktop-verifier'.padEnd(43, 'a')
async function challengeFor(value = verifier) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
  return btoa(String.fromCharCode(...hash))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}
function request(body: unknown) {
  return new Request('https://app.example/api/auth/token', { method: 'POST', body: JSON.stringify(body) })
}
async function sharedAuth() {
  const adapter = MemoryAdapter()
  const options = { adapter, providers: [], jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' as const } }
  await adapter.createUser({ id: 'user-123' })
  return { adapter, auth: createAuth(options), otherAuth: createAuth(options) }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('POST /token origin check', () => {
  it('reaches the token handler without an Origin header', async () => {
    const { auth } = await sharedAuth()
    const handler = createHandler(auth)
    const unknown = await handler(request({ code: 'unknown-code', codeVerifier: verifier }))
    expect(unknown.status).toBe(400)
    expect(await unknown.text()).toContain(ErrorCodes.TOKEN_EXPIRED)

    const code = await issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, await challengeFor())
    const response = await handler(request({ code, codeVerifier: verifier }))
    expect(response.status).toBe(200)
    expect((await auth.validateSession((await response.json()).token))?.user?.id).toBe('user-123')
  })

  it('still requires a trusted Origin on other POST routes', async () => {
    const { auth } = await sharedAuth()
    const response = await createHandler(auth)(new Request('https://app.example/api/auth/signout', { method: 'POST' }))
    expect(response.status).toBe(403)
  })
})

describe('handleToken', () => {
  it('rejects methods other than POST', async () => {
    const { auth } = await sharedAuth()
    await expect(handleToken(new Request('https://app.example/token'), auth)).rejects.toMatchObject({
      code: ErrorCodes.METHOD_NOT_ALLOWED,
      status: 405,
    })
  })

  it('rejects invalid JSON', async () => {
    const { auth } = await sharedAuth()
    await expect(
      handleToken(new Request('https://app.example/token', { method: 'POST', body: '{' }), auth),
    ).rejects.toMatchObject({ code: ErrorCodes.INVALID_REQUEST, status: 400 })
  })

  it.each([
    null,
    [],
    true,
    123,
    'body',
    {},
    { code: 'code' },
    { code: '', codeVerifier: verifier },
    { code: 42, codeVerifier: verifier },
    { code: {}, codeVerifier: verifier },
    { code: 'code', codeVerifier: [] },
    { code: 'code', codeVerifier: '' },
  ])('rejects malformed bodies: %j', async (body) => {
    const { auth } = await sharedAuth()
    await expect(handleToken(request(body), auth)).rejects.toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      status: 400,
    })
  })

  it('redeems a legitimate code once using the existing request and response API', async () => {
    const { auth } = await sharedAuth()
    const user = await auth.adapter.createUser({ name: 'Desktop user' })
    const code = await issueSessionExchange(auth, user, await challengeFor())
    const mintSession = vi.spyOn(authInternals(auth).kit, 'mintSession')
    const response = await handleToken(request({ code, codeVerifier: verifier }), auth)
    expect(response.status).toBe(200)
    expect((await auth.validateSession((await response.json()).token))?.user?.id).toBe(user.id)
    await expect(handleToken(request({ code, codeVerifier: verifier }), auth)).rejects.toMatchObject({
      code: ErrorCodes.TOKEN_EXPIRED,
    })
    expect(mintSession).toHaveBeenCalledExactlyOnceWith(user)
  })

  it('refuses a grant authorized before the user signed out everywhere', async () => {
    const { auth } = await sharedAuth()
    const user = await auth.adapter.createUser({ name: 'Desktop user' })
    const code = await issueSessionExchange(auth, user, await challengeFor())
    const mintSession = vi.spyOn(authInternals(auth).kit, 'mintSession')
    expect(await auth.revokeSessions(user.id)).toBe(true)
    await expect(handleToken(request({ code, codeVerifier: verifier }), auth)).rejects.toMatchObject({
      code: ErrorCodes.TOKEN_INVALID,
    })
    expect(mintSession).not.toHaveBeenCalled()
    await expect(handleToken(request({ code, codeVerifier: verifier }), auth)).rejects.toMatchObject({
      code: ErrorCodes.TOKEN_EXPIRED,
    })
  })

  it('mints with the authorized version so a revocation racing redemption still wins', async () => {
    const { auth } = await sharedAuth()
    const user = await auth.adapter.createUser({ name: 'Desktop user' })
    const code = await issueSessionExchange(auth, user, await challengeFor())
    const getUser = auth.adapter.getUser
    // The revocation lands after the version check but before the token is used.
    vi.spyOn(auth.adapter, 'getUser').mockImplementationOnce(async (id) => {
      const current = await getUser(id)
      await auth.revokeSessions(user.id)
      return current
    })
    const response = await handleToken(request({ code, codeVerifier: verifier }), auth)
    expect(await auth.validateSession((await response.json()).token)).toBeNull()
  })

  it('allows only one concurrent redemption across distinct Auth instances sharing storage', async () => {
    const { auth, otherAuth } = await sharedAuth()
    const code = await issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, await challengeFor())
    const first = vi.spyOn(authInternals(auth).kit, 'mintSession')
    const second = vi.spyOn(authInternals(otherAuth).kit, 'mintSession')
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, index) =>
        handleToken(request({ code, codeVerifier: verifier }), index % 2 ? auth : otherAuth),
      ),
    )
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(first.mock.calls.length + second.mock.calls.length).toBe(1)
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: ErrorCodes.TOKEN_EXPIRED })
    }
  })

  it('does not consume on a wrong verifier', async () => {
    const { auth } = await sharedAuth()
    const code = await issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, await challengeFor())
    await expect(handleToken(request({ code, codeVerifier: 'wrong'.padEnd(43, 'b') }), auth)).rejects.toMatchObject({
      code: ErrorCodes.CODE_VERIFIER_INVALID,
    })
    expect((await handleToken(request({ code, codeVerifier: verifier }), auth)).status).toBe(200)
  })

  it('expires at 60 seconds without creating a session', async () => {
    vi.useFakeTimers()
    const { auth } = await sharedAuth()
    const code = await issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, await challengeFor())
    const mintSession = vi.spyOn(authInternals(auth).kit, 'mintSession')
    vi.advanceTimersByTime(60_000)
    await expect(handleToken(request({ code, codeVerifier: verifier }), auth)).rejects.toMatchObject({
      code: ErrorCodes.TOKEN_EXPIRED,
    })
    expect(mintSession).not.toHaveBeenCalled()
  })

  it('keeps consumed records tombstoned until expiry and does not store the raw code or verifier', async () => {
    vi.useFakeTimers()
    const { auth, adapter } = await sharedAuth()
    const set = vi.spyOn(adapter.verification, 'set')
    const challenge = await challengeFor()
    const code = await issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, challenge)
    const original = set.mock.calls[0]![0]
    expect(original.id).toMatch(/^session-exchange:[A-Za-z0-9_-]{43}$/)
    expect(original.value).toBe(JSON.stringify({ userId: 'user-123', sessionVersion: 0, challenge }))
    expect(JSON.stringify(original)).not.toContain(code)
    expect(JSON.stringify(original)).not.toContain(verifier)
    await handleToken(request({ code, codeVerifier: verifier }), auth)
    const tombstone = await adapter.verification.get(original.id)
    expect(tombstone).toEqual({ ...original, value: '', version: 1 })
    await issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, challenge)
    expect(await adapter.verification.get(original.id)).toEqual(tombstone)
    expect(await adapter.verification.set(original, null)).toBe(false)
    expect(await adapter.verification.set(original, 0)).toBe(false)
    vi.advanceTimersByTime(60_000)
    await adapter.verification.deleteExpired(Date.now())
    expect(await adapter.verification.get(original.id)).toBeNull()
  })

  it('does not create a session if the code expires during storage consumption', async () => {
    vi.useFakeTimers()
    const { auth } = await sharedAuth()
    const code = await issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, await challengeFor())
    const mintSession = vi.spyOn(authInternals(auth).kit, 'mintSession')
    const store = auth.adapter.verification
    const set = store.set.bind(store)
    vi.spyOn(store, 'set').mockImplementation(async (record, version) => {
      vi.advanceTimersByTime(60_000)
      return set(record, version)
    })
    await expect(handleToken(request({ code, codeVerifier: verifier }), auth)).rejects.toMatchObject({
      code: ErrorCodes.TOKEN_EXPIRED,
    })
    expect(mintSession).not.toHaveBeenCalled()
  })

  it('never resets a transaction when random code issuance collides', async () => {
    const { auth } = await sharedAuth()
    const challenge = await challengeFor()
    vi.stubGlobal('crypto', { ...crypto, getRandomValues: (array: Uint8Array) => array })
    const code = await issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, challenge)
    await handleToken(request({ code, codeVerifier: verifier }), auth)
    await expect(issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, challenge)).rejects.toMatchObject({
      code: ErrorCodes.INTERNAL_ERROR,
    })
    await expect(handleToken(request({ code, codeVerifier: verifier }), auth)).rejects.toMatchObject({
      code: ErrorCodes.TOKEN_EXPIRED,
    })
  })

  it('issues distinct codes for the same user, challenge, and time', async () => {
    vi.useFakeTimers()
    const { auth } = await sharedAuth()
    const challenge = await challengeFor()
    const first = await issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, challenge)
    const second = await issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, challenge)
    expect(first).not.toBe(second)
    expect((await handleToken(request({ code: first, codeVerifier: verifier }), auth)).status).toBe(200)
    expect((await handleToken(request({ code: second, codeVerifier: verifier }), auth)).status).toBe(200)
  })

  it('rejects ordinary session JWTs, arbitrary signed JWTs, and unknown opaque codes', async () => {
    const { auth } = await sharedAuth()
    const challenge = await challengeFor()
    const codes = [
      (await auth.issueSession('user-123', { data: { challenge } })).token,
      await auth.signJWT({ sub: 'user-123', challenge }, { ttl: 60 }),
      'a'.repeat(43),
    ]
    const mintSession = vi.spyOn(authInternals(auth).kit, 'mintSession')
    for (const code of codes)
      await expect(handleToken(request({ code, codeVerifier: verifier }), auth)).rejects.toMatchObject({
        code: ErrorCodes.TOKEN_EXPIRED,
      })
    expect(mintSession).not.toHaveBeenCalled()
  })

  it('never restores the code when session issuance fails, and sanitizes the error', async () => {
    const { auth, otherAuth } = await sharedAuth()
    const code = await issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, await challengeFor())
    vi.spyOn(authInternals(auth).kit, 'mintSession').mockRejectedValue(new Error('private signing details'))
    const failed = await createHandler(auth)(request({ code, codeVerifier: verifier }))
    expect(failed.status).toBe(500)
    expect(await failed.text()).not.toContain('private')
    await expect(handleToken(request({ code, codeVerifier: verifier }), otherAuth)).rejects.toMatchObject({
      code: ErrorCodes.TOKEN_EXPIRED,
    })
  })

  it('sanitizes storage failures without issuing a session', async () => {
    const { auth } = await sharedAuth()
    const code = await issueSessionExchange(auth, { id: 'user-123', sessionVersion: 0 }, await challengeFor())
    const mintSession = vi.spyOn(authInternals(auth).kit, 'mintSession')
    vi.spyOn(auth.adapter.verification, 'set').mockRejectedValue(new Error('private database details'))
    const failed = await createHandler(auth)(request({ code, codeVerifier: verifier }))
    expect(failed.status).toBe(500)
    expect(await failed.text()).not.toContain('private')
    expect(mintSession).not.toHaveBeenCalled()
  })
})

describe('session exchange initiation', () => {
  it.each([
    '?code_challenge=',
    '?code_challenge=plain',
    `?code_challenge=${'a'.repeat(44)}`,
    `?code_challenge=${'+'.repeat(43)}`,
  ])('rejects malformed S256 challenges before contacting the provider: %s', async (query) => {
    const { auth, mockProvider } = setup()
    await expect(
      handleSignIn(new Request(`https://app.example/api/auth/mock${query}`), auth, 'mock'),
    ).rejects.toMatchObject({ code: ErrorCodes.INVALID_REQUEST })
    expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
  })
})

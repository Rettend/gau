import type { GauPlugin } from '../../src'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters/memory/index'
import { decodeJwt } from 'jose'
import { SESSION_COOKIE_NAME } from '../../src/core/cookies'
import { sessionClaims, setup } from '../handler'
import { prepareJWT } from '../../src/core/jwt'
import { createAuth } from '../../src/core/createAuth'
import { ErrorCodes, GauConfigError } from '../../src/core/errors'
import { createHandler } from '../../src'
import { createWebAuth } from '../../src/core/webAuth'
import { impersonation, isImpersonating, SESSION_STASH_COOKIE_NAME } from '../../src/plugins/impersonation'
import { roles } from '../../src/plugins/roles'
import { linkAccount } from '../adapters/accounts'

describe('impersonation', () => {
  const adapter = MemoryAdapter()
  const secret = 'super-secret-hs256-key-for-impersonation-tests'

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('configuration', () => {
    it('defaults allowed and protected roles to adminRoles and caps TTL at one hour', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles({ adminRoles: ['admin', 'superadmin'] }), impersonation()],
      })
      const admin = await auth.adapter.createUser({ role: 'superadmin' })
      const target = await auth.adapter.createUser({ role: 'user' })
      const protectedUser = await auth.adapter.createUser({ role: 'admin' })
      expect((await auth.startImpersonation(admin.id, target.id, { ttl: 4000 })).maxAge).toBe(3600)
      await expect(auth.startImpersonation(admin.id, protectedUser.id)).rejects.toMatchObject({ code: ErrorCodes.IMPERSONATION_TARGET_PROTECTED })
    })

    it('uses custom allowed roles, protected roles and maxTTL', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles({ adminRoles: ['admin'] }), impersonation({
          allowedRoles: ['support', 'admin'],
          cannotImpersonate: ['superadmin'],
          maxTTL: 7200,
        })],
      })
      const support = await auth.adapter.createUser({ role: 'support' })
      const admin = await auth.adapter.createUser({ role: 'admin' })
      const protectedUser = await auth.adapter.createUser({ role: 'superadmin' })
      expect((await auth.startImpersonation(support.id, admin.id)).maxAge).toBe(7200)
      await expect(auth.startImpersonation(support.id, protectedUser.id)).rejects.toMatchObject({ code: ErrorCodes.IMPERSONATION_TARGET_PROTECTED })
    })

    it('requires an earlier roles plugin and a JWT secret', () => {
      const options = { adapter, providers: [], jwt: { secret } }
      for (const plugins of [[impersonation()], [impersonation(), roles()]] as const) {
        expect(() => createAuth({ ...options, plugins })).toThrow(GauConfigError)
        expect(() => createAuth({ ...options, plugins })).toThrow('"impersonation" requires "roles" to appear earlier')
      }
      expect(() => createAuth({ ...options, jwt: {}, plugins: [roles(), impersonation()] })).toThrow(GauConfigError)
      expect(() => createAuth({ ...options, jwt: {}, plugins: [roles(), impersonation()] })).toThrow('requires jwt.secret')
    })

    it.each([0, -1, Infinity, 1.5])('rejects an invalid maximum TTL (%s)', (maxTTL) => {
      expect(() => createAuth({ adapter, providers: [], jwt: { secret }, plugins: [roles(), impersonation({ maxTTL })] }))
        .toThrow('maxTTL must be a positive integer')
    })
  })

  describe('startImpersonation', () => {
    it('successfully starts impersonation with valid admin and target', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation()],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      const result = await auth.startImpersonation(admin.id, target.id)

      expect(result).not.toBeNull()
      expect(result?.token).toBeDefined()
      expect(result?.cookie).toBeDefined()
      expect(result?.originalCookie).toBeDefined()
      expect(result?.maxAge).toBe(3600) // default maxTTL
    })

  it('creates a valid impersonation session', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation()],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      const result = await auth.startImpersonation(admin.id, target.id)

      // Validate the impersonation session
      const session = await auth.validateSession(result!.token)
      expect(session?.user?.id).toBe(target.id)
      expect(session?.session?.impersonatedBy).toBe(admin.id)
      expect(session?.session?.impersonationExpiresAt).toBeDefined()
    })

  it('isImpersonating helper returns true for impersonation session', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation()],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      const result = await auth.startImpersonation(admin.id, target.id)
      const session = await auth.validateSession(result!.token)

      expect(isImpersonating(session?.session ?? null)).toBe(true)
      expect(isImpersonating(null)).toBe(false)
    })

    it('keeps the impersonation claims in HTTP and framework client sessions', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, iss: 'gau-test', aud: 'gau-test' },
        plugins: [roles(), impersonation()],
      })
      const admin = await auth.adapter.createUser({ role: 'admin' })
      const target = await auth.adapter.createUser({ role: 'user' })
      const { token } = (await auth.startImpersonation(admin.id, target.id))!
      const request = new Request('https://example.test/api/auth/session', {
        headers: { Authorization: `Bearer ${token}` },
      })
      const webSession = await createWebAuth(auth).getSession(request)
      const httpResponse = await createHandler(auth)(request)
      const expected = {
        sub: target.id, iat: expect.any(Number), exp: expect.any(Number),
        impersonatedBy: admin.id, impersonationExpiresAt: expect.any(Number),
      }
      expect(httpResponse.status).toBe(200)
      expect((await httpResponse.json()).session).toEqual(expected)
      expect(webSession.session).toEqual(expected)
      expect(isImpersonating(webSession.session)).toBe(true)
    })

    it('respects custom TTL (capped by maxTTL)', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation({ maxTTL: 3600 })],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      // Request 2 hours, but capped at 1 hour (maxTTL)
      const result = await auth.startImpersonation(admin.id, target.id, { ttl: 7200 })
      expect(result?.maxAge).toBe(3600)
    })

    it('allows TTL below maxTTL', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation({ maxTTL: 3600 })],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      const result = await auth.startImpersonation(admin.id, target.id, { ttl: 1800 })
      expect(result?.maxAge).toBe(1800)
    })

    it('throws when admin user does not exist', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation()],
      })

      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      await expect(auth.startImpersonation('non-existent-admin', target.id)).rejects.toThrow('Admin user "non-existent-admin" not found')
    })

    it('throws when target user does not exist', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation()],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })

      await expect(auth.startImpersonation(admin.id, 'non-existent-target')).rejects.toThrow('Target user "non-existent-target" not found')
    })

    it('throws when admin lacks allowed role', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation({ allowedRoles: ['admin'] })],
      })

      const nonAdmin = await auth.adapter.createUser({ name: 'Regular User', role: 'user' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      await expect(auth.startImpersonation(nonAdmin.id, target.id)).rejects.toThrow('You are not allowed to impersonate users')
    })

    it('allows admin from adminUserIds even without role', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles({ adminUserIds: ['special-admin-id'] }), impersonation()],
      })

      const admin = await auth.adapter.createUser({ id: 'special-admin-id', name: 'Special Admin', role: 'user' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      const result = await auth.startImpersonation(admin.id, target.id)
      expect(result).not.toBeNull()
    })

    it('throws when target has protected role', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation({ cannotImpersonate: ['admin'] })],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target Admin', role: 'admin' })

      await expect(auth.startImpersonation(admin.id, target.id)).rejects.toThrow('Cannot impersonate users with protected roles')
    })

    it('calls onImpersonate hook with correct context', async () => {
      const onImpersonate = vi.fn()
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation({ onImpersonate })],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      await auth.startImpersonation(admin.id, target.id, { reason: 'Customer support request' })

      expect(onImpersonate).toHaveBeenCalledWith({
        adminUserId: admin.id,
        targetUserId: target.id,
        reason: 'Customer support request',
        timestamp: expect.any(Number),
      })
    })

    it('session cookie is properly formatted', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation()],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      const result = await auth.startImpersonation(admin.id, target.id)

      expect(result?.cookie).toContain(`${SESSION_COOKIE_NAME}=`)
      expect(result?.cookie).toContain('HttpOnly')
      expect(result?.cookie).toContain('Path=/')
      expect(result?.originalCookie).toContain(`${SESSION_STASH_COOKIE_NAME}=`)
    })
  })

  describe('endImpersonation', () => {
    it('returns null when no stash cookie is present', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation()],
      })

      const request = new Request('http://localhost/')
      const result = await auth.endImpersonation(request)

      expect(result).toBeNull()
    })

    it('successfully ends impersonation and restores admin session', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation()],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      // Start impersonation
      const startResult = await auth.startImpersonation(admin.id, target.id)

      // Create request with the live session and stash.
      const request = new Request('http://localhost/', {
        headers: {
          Cookie: `${startResult!.cookie.split(';')[0]}; ${startResult!.originalCookie.split(';')[0]}`,
        },
      })

      // End impersonation
      const endResult = await auth.endImpersonation(request)

      expect(endResult).not.toBeNull()
      expect(endResult?.token).toBeDefined()
      expect(endResult?.cookie).toBeDefined()
      expect(endResult?.clearCookies.length).toBeGreaterThan(0)

      // Verify admin session is restored
      const restoredSession = await auth.validateSession(endResult!.token)
      expect(restoredSession?.user?.id).toBe(admin.id)
    })

    it('returns null when stash token is invalid', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation()],
      })

      const admin = await auth.adapter.createUser({ role: 'admin' })
      const target = await auth.adapter.createUser({})
      const current = await auth.startImpersonation(admin.id, target.id)
      const request = new Request('http://localhost/', {
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${current!.token}; ${SESSION_STASH_COOKIE_NAME}=invalid-token`,
        },
      })

      const result = await auth.endImpersonation(request)
      expect(result).toBeNull()
    })

    it('returns null when admin user no longer exists', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation()],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      // Start impersonation
      const startResult = await auth.startImpersonation(admin.id, target.id)

      // Delete admin user
      await auth.adapter.deleteUser(admin.id)

      // Create request with the live session and stash.
      const request = new Request('http://localhost/', {
        headers: {
          Cookie: `${startResult!.cookie.split(';')[0]}; ${startResult!.originalCookie.split(';')[0]}`,
        },
      })

      // End impersonation should fail
      const endResult = await auth.endImpersonation(request)
      expect(endResult).toBeNull()
    })

    it('clearCookies contains cookie to remove stash', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation()],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      const startResult = await auth.startImpersonation(admin.id, target.id)

      const request = new Request('http://localhost/', {
        headers: {
          Cookie: `${startResult!.cookie.split(';')[0]}; ${startResult!.originalCookie.split(';')[0]}`,
        },
      })

      const endResult = await auth.endImpersonation(request)

      // Check that clearCookies contains the stash cookie removal
      expect(endResult?.clearCookies.length).toBe(1)
      expect(endResult?.clearCookies[0]).toContain(SESSION_STASH_COOKIE_NAME)
      expect(endResult?.clearCookies[0]).toContain('Max-Age=0')
    })

    it('requires a matching active impersonation and a stash with the correct purpose', async () => {
      const open = () => createAuth({ adapter, providers: [], jwt: { secret }, plugins: [roles(), impersonation()] })
      const auth = open()
      const admin = await auth.adapter.createUser({ role: 'admin' })
      const otherAdmin = await auth.adapter.createUser({ role: 'admin' })
      const target = await auth.adapter.createUser({})
      const first = (await auth.startImpersonation(admin.id, target.id))!
      const second = (await auth.startImpersonation(otherAdmin.id, target.id))!
      const stash = first.originalCookie.split(';')[0]!
      const request = (...cookies: string[]) => new Request('https://example.com/', { headers: { Cookie: cookies.join('; ') } })

      const stashToken = stash.slice(stash.indexOf('=') + 1)
      expect(decodeJwt(stashToken)).toMatchObject({ typ: 'gau:stash', adminUserId: admin.id })
      expect(await auth.validateSession(stashToken)).toBeNull()
      expect(await auth.endImpersonation(request(stash))).toBeNull()
      expect(await auth.endImpersonation(request(stash, second.cookie.split(';')[0]!))).toBeNull()
      const ordinary = (await auth.issueSession(target.id, { data: { adminUserId: admin.id } })).token
      expect(await auth.endImpersonation(request(stash, `${SESSION_COOKIE_NAME}=${ordinary}`))).toBeNull()
      expect(await auth.endImpersonation(request(first.cookie.split(';')[0]!, `${SESSION_STASH_COOKIE_NAME}=${ordinary}`))).toBeNull()
      // A stash created before an instance restart still works with the same keys.
      expect(await open().endImpersonation(request(stash, first.cookie.split(';')[0]!))).not.toBeNull()

      await auth.adapter.updateUser({ id: admin.id, role: 'user' })
      expect(await auth.endImpersonation(request(stash, first.cookie.split(';')[0]!))).toBeNull()
      await auth.adapter.updateUser({ id: admin.id, role: 'admin' })
      await auth.revokeSessions(admin.id)
      expect(await auth.endImpersonation(request(stash, first.cookie.split(';')[0]!))).toBeNull()
    })
  })

  describe('impersonation session validation', () => {
    it('impersonation session expires after TTL', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation({ maxTTL: 60 })],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      const result = await auth.startImpersonation(admin.id, target.id, { ttl: 60 })

      // Validate immediately - should work
      let session = await auth.validateSession(result!.token)
      expect(session).not.toBeNull()

      // Advance past expiration
      vi.advanceTimersByTime(61 * 1000)

      session = await auth.validateSession(result!.token)
      expect(session).toBeNull()
    })

    it('caps refresh TTL and enforces the impersonation claim independently of exp', async () => {
      const auth = createAuth({ adapter, providers: [], jwt: { secret }, plugins: [roles(), impersonation({ maxTTL: 60 })] })
      const admin = await auth.adapter.createUser({ role: 'admin' })
      const target = await auth.adapter.createUser({})
      const started = (await auth.startImpersonation(admin.id, target.id))!
      const impersonationExpiresAt = Math.floor(Date.now() / 1000) + 60
      vi.advanceTimersByTime(10_000)
      for (const ttl of [undefined, 3600, 0]) {
        const refreshed = await auth.refreshSession(started.token, { ttl })
        expect(refreshed?.maxAge).toBe(50)
        expect(await sessionClaims(refreshed!.token, secret)).toMatchObject({
          exp: impersonationExpiresAt,
          impersonationExpiresAt,
        })
      }

      const claims = { sub: target.id, typ: 'gau:session', sessionVersion: 0, impersonatedBy: admin.id, impersonationExpiresAt }
      // Impersonation sessions must name the operator's session version.
      const unversioned = await prepareJWT(secret).sign(claims, { ttl: 3600 })
      expect(await auth.validateSession(unversioned)).toBeNull()
      expect(await auth.refreshSession(unversioned)).toBeNull()
      const token = await prepareJWT(secret).sign({ ...claims, impersonatorVersion: 0 }, { ttl: 3600 })
      expect(await auth.validateSession(token)).not.toBeNull()
      vi.advanceTimersByTime(50_000)
      expect(await sessionClaims(token, secret)).not.toBeNull()
      expect(await auth.validateSession(token)).toBeNull()
      expect(await auth.refreshSession(token)).toBeNull()
    })
  })

  describe('target protection', () => {
    it('rechecks protected roles and IDs on validation and refresh', async () => {
      const options = { adapter, providers: [], jwt: { secret } }
      const auth = createAuth({ ...options, plugins: [roles(), impersonation({ cannotImpersonate: ['owner'] })] })
      const operator = await auth.adapter.createUser({ role: 'admin' })
      const target = await auth.adapter.createUser({ role: 'user' })
      const { token } = await auth.startImpersonation(operator.id, target.id)
      const updated = createAuth({ ...options, plugins: [roles({ adminUserIds: [target.id] }), impersonation()] })
      expect(await updated.validateSession(token)).toBeNull()
      expect(await updated.refreshSession(token)).toBeNull()
      await auth.adapter.updateUser({ id: target.id, role: 'owner' })
      expect(await auth.validateSession(token)).toBeNull()
      expect(await auth.refreshSession(token)).toBeNull()
    })

    it('protects administrators listed by ID, separately from who may impersonate', async () => {
      const auth = createAuth({
        adapter, providers: [], jwt: { secret },
        plugins: [roles({ adminUserIds: ['owner-by-id'] }), impersonation({ allowedRoles: ['support'] })],
      })
      const support = await auth.adapter.createUser({ role: 'support' })
      const owner = await auth.adapter.createUser({ id: 'owner-by-id', role: 'user' })
      const customer = await auth.adapter.createUser({ role: 'user' })
      expect(auth.isAdmin(owner)).toBe(true)
      await expect(auth.startImpersonation(support.id, owner.id)).rejects.toMatchObject({ code: ErrorCodes.IMPERSONATION_TARGET_PROTECTED })
      expect(await auth.startImpersonation(support.id, customer.id)).toMatchObject({ token: expect.any(String) })
    })
  })

  describe('operator binding', () => {
    function open() {
      return createAuth({
        adapter, providers: [], jwt: { secret },
        plugins: [roles(), impersonation({ allowedRoles: ['support', 'admin'] })],
      })
    }

    it('ends the target session when the operator signs out everywhere, is removed or loses permission', async () => {
      const auth = open()
      for (const change of ['revoke', 'demote', 'delete'] as const) {
        const operator = await auth.adapter.createUser({ role: 'support' })
        const target = await auth.adapter.createUser({})
        const { token } = await auth.startImpersonation(operator.id, target.id)
        expect(await auth.validateSession(token)).not.toBeNull()
        if (change === 'revoke') await auth.revokeSessions(operator.id)
        else if (change === 'demote') await auth.adapter.updateUser({ id: operator.id, role: 'user' })
        else await auth.adapter.deleteUser(operator.id)
        expect(await auth.validateSession(token)).toBeNull()
        expect(await auth.refreshSession(token)).toBeNull()
      }
    })

    it('still ends the session when the target is revoked, and still restores the operator', async () => {
      const auth = open()
      const operator = await auth.adapter.createUser({ role: 'admin' })
      const target = await auth.adapter.createUser({})
      const first = await auth.startImpersonation(operator.id, target.id)
      await auth.revokeSessions(target.id)
      expect(await auth.validateSession(first.token)).toBeNull()

      const second = await auth.startImpersonation(operator.id, target.id)
      const refreshed = (await auth.refreshSession(second.token))!
      expect(await auth.validateSession(refreshed.token)).not.toBeNull()
      const ended = await auth.endImpersonation(new Request('https://example.com/', {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${refreshed.token}; ${second.originalCookie.split(';')[0]}` },
      }))
      expect((await auth.validateSession(ended!.token))?.user?.id).toBe(operator.id)
    })

    it('keeps the operator version on the server', async () => {
      const auth = open()
      const operator = await auth.adapter.createUser({ role: 'admin', sessionVersion: 3 })
      const target = await auth.adapter.createUser({})
      const { token } = await auth.startImpersonation(operator.id, target.id)
      expect(decodeJwt(token)).toMatchObject({ impersonatedBy: operator.id, impersonatorVersion: 3 })
      const response = await createHandler(auth)(new Request('https://example.test/api/auth/session', {
        headers: { Authorization: `Bearer ${token}` },
      }))
      expect(JSON.stringify(await response.json())).not.toContain('impersonatorVersion')
    })
  })

  describe('sign-in methods', () => {
    it('cannot link or unlink sign-in methods while impersonating', async () => {
      const { mockProvider } = setup()
      const auth = createAuth({
        adapter: MemoryAdapter(), providers: [mockProvider, { ...mockProvider, id: 'other' }, { ...mockProvider, id: 'available' }], jwt: { secret },
        plugins: [roles(), impersonation()],
      })
      const handler = createHandler(auth)
      const operator = await auth.adapter.createUser({ role: 'admin' })
      const target = await auth.adapter.createUser({})
      await linkAccount(auth.adapter, { userId: target.id, provider: 'mock', providerAccountId: 'one' })
      await linkAccount(auth.adapter, { userId: target.id, provider: 'other', providerAccountId: 'two' })
      const { token } = await auth.startImpersonation(operator.id, target.id)
      const request = new Request('https://example.com/api/auth/session', { headers: { Authorization: `Bearer ${token}` } })
      const restricted = {
        providers: ['mock', 'other', 'available'],
        linkProviders: [],
        accounts: [{ canUnlink: false }, { canUnlink: false }],
      }
      expect(await (await handler(request)).json()).toMatchObject(restricted)
      expect(await createWebAuth(auth).getSession(request)).toMatchObject(restricted)
      const sessions: Record<string, string>[] = [{ Cookie: `${SESSION_COOKIE_NAME}=${token}` }, { Authorization: `Bearer ${token}` }]
      for (const headers of sessions) {
        const link = await handler(new Request('https://example.com/api/auth/link/mock?redirect=false', { headers }))
        expect(link.status).toBe(403)
        expect(await link.json()).toMatchObject({ error: { code: ErrorCodes.LINKING_NOT_ALLOWED } })
      }
      const unlink = await handler(new Request('https://example.com/api/auth/unlink/mock', {
        method: 'POST', headers: { Origin: 'https://example.com', Authorization: `Bearer ${token}` },
      }))
      expect(unlink.status).toBe(403)
      expect(mockProvider.getAuthorizationUrl).not.toHaveBeenCalled()
      expect(await auth.adapter.getAccounts(target.id)).toHaveLength(2)
    })
  })

  describe('signing out everywhere', () => {
    it('is refused while impersonating, but a plain sign-out ends the impersonation', async () => {
      const auth = createAuth({ adapter: MemoryAdapter(), providers: [], jwt: { secret }, plugins: [roles(), impersonation()] })
      const handler = createHandler(auth)
      const operator = await auth.adapter.createUser({ role: 'admin' })
      const target = await auth.adapter.createUser({})
      const { token } = await auth.startImpersonation(operator.id, target.id)
      const signOut = (query: string, headers: Record<string, string>) => handler(new Request(`https://example.com/api/auth/signout${query}`, {
        method: 'POST', headers: { Origin: 'https://example.com', ...headers },
      }))

      const sessions: Record<string, string>[] = [{ Authorization: `Bearer ${token}` }, { Cookie: `${SESSION_COOKIE_NAME}=${token}` }]
      for (const headers of sessions) {
        const refused = await signOut('?everywhere=true', headers)
        expect(refused.status).toBe(403)
        expect(await refused.json()).toMatchObject({ error: { code: ErrorCodes.LINKING_NOT_ALLOWED } })
        expect((await auth.adapter.getUser(target.id))?.sessionVersion).toBe(target.sessionVersion)
        expect(await auth.validateSession(token)).not.toBeNull()
      }

      expect((await signOut('', { Authorization: `Bearer ${token}` })).status).toBe(200)
      expect((await auth.adapter.getUser(target.id))?.sessionVersion).toBe(target.sessionVersion)
    })

    it('still works for an ordinary session', async () => {
      const auth = createAuth({ adapter: MemoryAdapter(), providers: [], jwt: { secret }, plugins: [roles(), impersonation()] })
      const user = await auth.adapter.createUser({})
      const token = (await auth.issueSession(user.id)).token
      const response = await createHandler(auth)(new Request('https://example.com/api/auth/signout?everywhere=true', {
        method: 'POST', headers: { Origin: 'https://example.com', Authorization: `Bearer ${token}` },
      }))
      expect(response.status).toBe(200)
      expect(await auth.validateSession(token)).toBeNull()
    })
  })

  describe('routes', () => {
    const root = 'https://example.com'
    const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
      new Request(`${root}/api/auth/${path}`, {
        method: 'POST', headers: { Origin: root, 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const cookieValue = (header: string) => header.split(';', 1)[0]!

    it('caps delegation and refresh at the original deadline and restores the exact admin session', async () => {
      const auth = createAuth({ adapter, providers: [], jwt: { secret }, plugins: [roles(), impersonation()] })
      const admin = await auth.adapter.createUser({ role: 'admin', sessionVersion: 3 })
      const target = await auth.adapter.createUser({})
      const original = await auth.issueSession(admin.id, { data: { scope: 'support-only' }, ttl: 60 })
      const handler = createHandler(auth)
      vi.advanceTimersByTime(10_000)
      const started = await handler(post('impersonation/start', { userId: target.id }, { Cookie: cookieValue(original.cookie) }))
      const [session, stash] = started.headers.getSetCookie()
      const { exp } = decodeJwt(original.token)
      expect(await started.json()).toEqual({ impersonationExpiresAt: exp })
      expect(session).toContain('Max-Age=50')
      expect(stash).toContain('Max-Age=50')
      expect(stash).toContain('HttpOnly')
      const token = cookieValue(session).slice(SESSION_COOKIE_NAME.length + 1)
      expect(decodeJwt(token)).toMatchObject({ exp, impersonationExpiresAt: exp })
      expect(JSON.stringify(decodeJwt(token))).not.toContain(original.token)
      expect(decodeJwt(token)).not.toHaveProperty('scope')

      vi.advanceTimersByTime(20_000)
      const refreshed = await auth.refreshSession(token, { ttl: 3600 })
      expect(refreshed?.maxAge).toBe(30)
      const Cookie = `${cookieValue(refreshed!.cookie)}; ${cookieValue(stash)}`
      const ended = await handler(post('impersonation/end', undefined, { Cookie }))
      expect(ended.status).toBe(200)
      const [restored] = ended.headers.getSetCookie()
      expect(decodeJwt(cookieValue(restored).slice(SESSION_COOKIE_NAME.length + 1))).toMatchObject({
        sub: admin.id,
        scope: 'support-only',
        exp,
      })
      expect(restored).toContain('Max-Age=30')
      vi.advanceTimersByTime(30_000)
      expect(await auth.validateSession(token)).toBeNull()
      expect((await handler(post('impersonation/end', undefined, { Cookie }))).status).toBe(401)
    })

    it('revalidates the original claims and rejects stashes from another start by the same admin', async () => {
      let permitted = true
      const auth = createAuth({
        adapter, providers: [], jwt: { secret },
        plugins: [roles(), impersonation(), {
          id: 'policy', session: { verify: claims => !claims.restricted || permitted },
        } satisfies GauPlugin],
      })
      const admin = await auth.adapter.createUser({ role: 'admin' })
      const target = await auth.adapter.createUser({})
      const original = await auth.issueSession(admin.id, { data: { restricted: true } })
      const handler = createHandler(auth)
      const start = () => handler(post('impersonation/start', { userId: target.id }, { Cookie: cookieValue(original.cookie) }))
      const [session, stash] = (await start()).headers.getSetCookie().map(cookieValue)
      const [, otherStash] = (await start()).headers.getSetCookie().map(cookieValue)
      const trusted = await auth.startImpersonation(admin.id, target.id)
      const end = (binding: string) => handler(post('impersonation/end', undefined, { Cookie: `${session}; ${binding}` }))
      expect((await end(otherStash!)).status).toBe(401)
      expect((await end(cookieValue(trusted.originalCookie))).status).toBe(401)
      permitted = false
      const denied = await end(stash!)
      expect(denied.status).toBe(401)
      expect(denied.headers.getSetCookie()).toEqual([])
    })

    it('refuses to adopt a newer operator version after the cookie was validated', async () => {
      const auth = createAuth({
        adapter, providers: [], jwt: { secret }, plugins: [roles(), impersonation(), {
          id: 'revoke', session: {
            async verify(claims) {
              await adapter.incrementSessionVersion!(claims.sub as string)
              return true
            },
          },
        } satisfies GauPlugin],
      })
      const admin = await auth.adapter.createUser({ role: 'admin' })
      const target = await auth.adapter.createUser({})
      const { cookie } = await auth.issueSession(admin.id)
      const response = await createHandler(auth)(post('impersonation/start', { userId: target.id }, { Cookie: cookieValue(cookie) }))
      expect(response.status).toBe(403)
      expect(response.headers.getSetCookie()).toEqual([])
    })

    it('refuses an oversized stash before replacing the admin cookie', async () => {
      const auth = createAuth({ adapter, providers: [], jwt: { secret }, plugins: [roles(), impersonation()] })
      const admin = await auth.adapter.createUser({ role: 'admin' })
      const target = await auth.adapter.createUser({})
      const { cookie } = await auth.issueSession(admin.id, { data: { large: 'x'.repeat(2200) } })
      const response = await createHandler(auth)(post('impersonation/start', { userId: target.id }, { Cookie: cookieValue(cookie) }))
      expect(response.status).toBe(400)
      expect(response.headers.getSetCookie()).toEqual([])
    })

    it('requires a cookie session, issues both cookies, and refuses nested impersonation', async () => {
      const onImpersonate = vi.fn()
      const auth = createAuth({
        adapter, providers: [], development: true, jwt: { secret }, cookies: { httpOnly: false, path: '/app' },
        plugins: [roles(), impersonation({ onImpersonate })],
      })
      const handler = createWebAuth(auth).handle
      const admin = await auth.adapter.createUser({ role: 'admin' })
      const target = await auth.adapter.createUser({})
      const adminToken = (await auth.issueSession(admin.id)).token
      const body = { userId: target.id, reason: 'Support', ttl: 25 }
      const path = 'impersonation/start'
      expect((await handler(post(path, body))).status).toBe(401)
      const bearer = await handler(post(path, body, { Authorization: `Bearer ${adminToken}` }))
      expect(bearer.status).toBe(400)
      expect(await bearer.json()).toMatchObject({ error: { code: ErrorCodes.INVALID_REQUEST, message: 'Impersonation routes need a cookie session.' } })
      const sessionName = '__gau-session-token'
      const stashName = '__gau-session-stash'
      const adminCookie = `${sessionName}=${adminToken}`
      for (const invalid of [[], null, { userId: '' }, { ...body, ttl: -1 }, { ...body, ttl: 1.5 }, { ...body, reason: 123 }]) {
        const response = await handler(post(path, invalid, { Cookie: adminCookie }))
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ error: { code: ErrorCodes.INVALID_REQUEST } })
      }
      expect(onImpersonate).not.toHaveBeenCalled()

      const startRequest = post(path, body, { Cookie: adminCookie })
      const started = await handler(startRequest)
      expect(started.status).toBe(200)
      expect(await started.json()).toEqual({ impersonationExpiresAt: Math.floor(Date.now() / 1000) + 25 })
      expect(onImpersonate).toHaveBeenCalledExactlyOnceWith({
        adminUserId: admin.id, targetUserId: target.id, reason: body.reason, timestamp: expect.any(Number), request: startRequest,
      })
      const [session, stash] = started.headers.getSetCookie()
      expect(session).toContain(`${sessionName}=`)
      expect(stash).toContain(`${stashName}=`)
      expect(session).not.toContain('HttpOnly')
      expect(stash).toContain('HttpOnly')
      for (const header of [session, stash]) {
        expect(header).toContain('Path=/app')
        expect(header).toContain('Max-Age=25')
        expect(header).not.toContain('Secure')
      }
      const currentCookie = [session, stash].map(cookieValue).join('; ')
      const restoredByServer = await auth.endImpersonation(
        post('impersonation/end', undefined, { Cookie: currentCookie }),
      )
      expect((await auth.validateSession(restoredByServer!.token))?.user?.id).toBe(admin.id)
      expect(restoredByServer?.cookie).toContain('HttpOnly')
      const nested = await handler(post(path, body, { Cookie: currentCookie }))
      expect(nested.status).toBe(403)
      expect(await nested.json()).toMatchObject({
        error: { code: ErrorCodes.IMPERSONATION_NOT_ALLOWED, message: 'End the current impersonation first.' },
      })
      const end = await handler(post('impersonation/end', undefined, { Cookie: currentCookie }))
      expect(end.status).toBe(200)
      expect(await end.json()).toEqual({ message: 'Impersonation ended' })
      const [restored, cleared] = end.headers.getSetCookie()
      expect(restored).toContain('HttpOnly')
      expect((await auth.validateSession(cookieValue(restored).slice(sessionName.length + 1)))?.user?.id).toBe(admin.id)
      expect(cleared).toContain(`${stashName}=;`)
      expect(cleared).toContain('Max-Age=0')
      expect(cleared).toContain('HttpOnly')
    })

    it('returns the same end error for anonymous and ordinary sessions', async () => {
      const auth = createAuth({ adapter, providers: [], jwt: { secret }, plugins: [roles(), impersonation()] })
      const user = await auth.adapter.createUser({})
      const token = (await auth.issueSession(user.id)).token
      const handler = createHandler(auth)
      for (const headers of [{}, { Cookie: `${SESSION_COOKIE_NAME}=${token}` }]) {
        const response = await handler(post('impersonation/end', undefined, headers as Record<string, string>))
        expect(response.status).toBe(401)
        expect(await response.json()).toMatchObject({
          error: { code: ErrorCodes.UNAUTHORIZED, message: 'No active impersonation session.' },
        })
      }
      const bearer = await handler(post('impersonation/end', undefined, { Authorization: `Bearer ${token}` }))
      expect(bearer.status).toBe(400)
      expect(await bearer.json()).toMatchObject({ error: { code: ErrorCodes.INVALID_REQUEST } })
    })

    it('does not mount routes when disabled but retains the server API', async () => {
      const auth = createAuth({ adapter, providers: [], jwt: { secret }, plugins: [roles(), impersonation({ routes: false })] })
      const handler = createHandler(auth)
      expect((await handler(post('impersonation/start'))).status).toBe(404)
      expect((await handler(post('impersonation/end'))).status).toBe(404)
      expect(auth.startImpersonation).toBeTypeOf('function')
    })

    it('clears the stash when signing out only with the plugin installed', async () => {
      const request = post('signout', undefined, { Cookie: `${SESSION_STASH_COOKIE_NAME}=stash` })
      const options = { adapter, providers: [], jwt: { secret } }
      const plain = await createHandler(createAuth(options))(request)
      const installed = await createHandler(createAuth({ ...options, plugins: [roles(), impersonation()] }))(request)
      expect(plain.headers.getSetCookie().find(cookie => cookie.startsWith(`${SESSION_STASH_COOKIE_NAME}=`))).toBeUndefined()
      const cleared = installed.headers.getSetCookie().find(cookie => cookie.startsWith(`${SESSION_STASH_COOKIE_NAME}=`))
      expect(cleared).toContain(`${SESSION_STASH_COOKIE_NAME}=;`)
      expect(cleared).toContain('Max-Age=0')
    })

    it('reads stashes signed by the 1.x key derivation', async () => {
      const jwt = { secret, iss: 'issuer', aud: 'audience' }
      const auth = createAuth({ adapter, providers: [], jwt, plugins: [roles(), impersonation()] })
      const admin = await auth.adapter.createUser({ role: 'admin', sessionVersion: 1 })
      const target = await auth.adapter.createUser({})
      const active = await auth.startImpersonation(admin.id, target.id)
      const stash = await prepareJWT(secret)
        .hmacRing('gau:stash')
        .sign(
          {
            typ: 'gau:stash',
            adminUserId: admin.id,
            sessionVersion: admin.sessionVersion,
            exp: Math.floor(Date.now() / 1000) + 60,
          },
          jwt,
        )
      const response = await createHandler(auth)(
        post('impersonation/end', undefined, {
          Cookie: `${cookieValue(active.cookie)}; ${SESSION_STASH_COOKIE_NAME}=${stash}`,
        }),
      )
      expect(response.status).toBe(200)
      expect(response.headers.getSetCookie()).toHaveLength(3)
    })
  })

  describe('edge cases', () => {
    it('allows impersonating user with no role', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation({ cannotImpersonate: ['admin'] })],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User' }) // No role

      const result = await auth.startImpersonation(admin.id, target.id)
      expect(result).not.toBeNull()
    })

    it('admin can impersonate if they have allowed role', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles({ adminRoles: ['admin', 'superadmin'] }), impersonation({ allowedRoles: ['admin', 'support'] })],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      const result = await auth.startImpersonation(admin.id, target.id)
      expect(result).not.toBeNull()
    })

    it('onImpersonate hook is optional', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation()],
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const target = await auth.adapter.createUser({ name: 'Target User', role: 'user' })

      // Should not throw even without onImpersonate hook
      const result = await auth.startImpersonation(admin.id, target.id)
      expect(result).not.toBeNull()
    })

    it('error codes are correct', () => {
      expect(ErrorCodes.IMPERSONATION_NOT_ALLOWED).toBe('IMPERSONATION_NOT_ALLOWED')
      expect(ErrorCodes.IMPERSONATION_TARGET_PROTECTED).toBe('IMPERSONATION_TARGET_PROTECTED')
    })
  })

  describe('use cases', () => {
    it('customer support scenario', async () => {
      const auditLog: any[] = []

      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation({
          allowedRoles: ['support', 'admin'],
          maxTTL: 1800, // 30 minutes
          onImpersonate: ({ adminUserId, targetUserId, reason, timestamp }) => {
            auditLog.push({ adminUserId, targetUserId, reason, timestamp })
          },
        })],
      })

      // Support agent helps a customer
      const supportAgent = await auth.adapter.createUser({ name: 'Support Agent', role: 'support' })
      const customer = await auth.adapter.createUser({ name: 'John Doe', email: 'john@example.com', role: 'user' })

      // Start impersonation to help customer
      const result = await auth.startImpersonation(supportAgent.id, customer.id, {
        reason: 'Helping customer with billing issue #12345',
      })

      expect(result).not.toBeNull()
      expect(auditLog).toHaveLength(1)
      expect(auditLog[0].reason).toBe('Helping customer with billing issue #12345')

      // Verify support agent sees customer's session
      const impersonationSession = await auth.validateSession(result!.token)
      expect(impersonationSession?.user?.email).toBe('john@example.com')
      expect(isImpersonating(impersonationSession?.session ?? null)).toBe(true)

      // End impersonation
      const request = new Request('http://localhost/', {
        headers: { Cookie: `${result!.cookie.split(';')[0]}; ${result!.originalCookie.split(';')[0]}` },
      })
      const endResult = await auth.endImpersonation(request)

      expect(endResult).not.toBeNull()
      const restoredSession = await auth.validateSession(endResult!.token)
      expect(restoredSession?.user?.id).toBe(supportAgent.id)
    })

    it('admin debugging scenario', async () => {
      const auth = createAuth({
        adapter,
        providers: [],
        jwt: { secret, algorithm: 'HS256' },
        plugins: [roles(), impersonation({ maxTTL: 300 })], // 5 minutes max for debugging
      })

      const admin = await auth.adapter.createUser({ name: 'Admin', role: 'admin' })
      const problematicUser = await auth.adapter.createUser({ name: 'Problematic User', role: 'user' })

      // Admin impersonates user to debug an issue
      const result = await auth.startImpersonation(admin.id, problematicUser.id, {
        ttl: 300,
        reason: 'Debugging reported issue with user dashboard',
      })

      expect(result?.maxAge).toBe(300)

      // Session contains impersonation metadata
      const payload = await sessionClaims<{
        sub: string
        impersonatedBy: string
        impersonationExpiresAt: number
      }>(result!.token, secret)

      expect(payload?.sub).toBe(problematicUser.id)
      expect(payload?.impersonatedBy).toBe(admin.id)
      expect(payload?.impersonationExpiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000))
    })
  })
})

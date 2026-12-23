import type { CreateUserContext } from '../../src'
import { describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters'
import { createAuth } from '../../src/core/createAuth'
import { handleCallback } from '../../src/core/handlers/callback'
import { roles } from '../../src/plugins/roles'
import { bindOAuthCallback, mockProvider, STATE } from '../handler'

describe('roles', () => {
  it('assigns defaultRole on first sign-in when resolveOnCreate is undefined', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      plugins: [roles({ defaultRole: 'user' })],
    })

    const state = STATE
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, request)

    await handleCallback(request, auth, 'mock')
    const user = await auth.adapter.getUserByEmail('user@provider.com')
    expect(user?.role).toBe('user')
  })

  it('assigns resolveOnCreate return value on first sign-in', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      plugins: [roles({ defaultRole: 'user', resolveOnCreate: () => 'admin' })],
    })

    const state = STATE
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, request)

    await handleCallback(request, auth, 'mock')
    const user = await auth.adapter.getUserByEmail('user@provider.com')
    expect(user?.role).toBe('admin')
  })

  it('gives resolveOnCreate a null email when the provider did not verify it', async () => {
    const resolveOnCreate = vi.fn(({ email }: CreateUserContext) => email?.endsWith('@company.com') ? 'admin' : undefined)
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      plugins: [roles({ defaultRole: 'user', resolveOnCreate })],
    })
    mockProvider.validateCallback.mockResolvedValueOnce({
      user: { id: 'provider-user-id', name: 'Attacker', email: 'attacker@company.com', emailVerified: false, avatar: null, raw: {} },
      tokens: { accessToken: 'access-token' },
    })

    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}`)
    await bindOAuthCallback(auth, request)
    await handleCallback(request, auth, 'mock')

    expect(resolveOnCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      email: null,
      profile: expect.objectContaining({ email: 'attacker@company.com', emailVerified: false }),
    }))
    expect((await auth.adapter.getUserByAccount('mock', 'provider-user-id'))?.role).toBe('user')
  })

  it('refuses to create a user if resolveOnCreate throws', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      plugins: [roles({ defaultRole: 'user', resolveOnCreate: () => { throw new Error('boom') } })],
    })

    const state = STATE
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}`)
    await bindOAuthCallback(auth, request)

    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(403)
    expect(await response.text()).toContain('AUTH_HOOK_FAILED')
    expect(await auth.adapter.getUserByEmail('user@provider.com')).toBeNull()
    expect(await auth.adapter.getUserByAccount('mock', 'provider-user-id')).toBeNull()
  })

  it('session exposes user.role after sign-in', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      plugins: [roles({ defaultRole: 'admin' })],
    })

    const state = STATE
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${state}&redirect=false`)
    await bindOAuthCallback(auth, request)
    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(200)

    const { user } = await response.json()
    expect(user.role).toBe('admin')
    expect(user.isAdmin).toBe(true)
  })

  it('does not crash if adapter returns users without role (no column)', async () => {
    // MemoryAdapter does not enforce schema; simulate an existing user without role
    const plainAuth = createAuth({ adapter: MemoryAdapter(), providers: [] })
    const created = await plainAuth.adapter.createUser({ email: 'norole@example.com' })
    expect(created.role).toBeUndefined()

    const fetched = await plainAuth.adapter.getUser(created.id)
    expect(fetched?.role).toBeUndefined()
  })

  it('marks session.user.isAdmin when role matches configured adminRoles', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      plugins: [roles({ adminRoles: ['super'], defaultRole: 'user' })],
    })

    const user = await auth.adapter.createUser({ id: 'super-user', email: 'admin@example.com', role: 'super' })
    const token = (await auth.issueSession(user.id)).token
    const session = await auth.validateSession(token)

    expect(session?.user?.role).toBe('super')
    expect(session?.user?.isAdmin).toBe(true)
  })

  it('marks session.user.isAdmin when id is listed in adminUserIds', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      plugins: [roles({ adminRoles: [], adminUserIds: ['privileged'], defaultRole: 'user' })],
    })

    const user = await auth.adapter.createUser({ id: 'privileged', email: 'vip@example.com', role: 'member' })
    const token = (await auth.issueSession(user.id)).token
    const session = await auth.validateSession(token)

    expect(session?.user?.role).toBe('member')
    expect(session?.user?.isAdmin).toBe(true)
    expect(auth.isAdmin(user)).toBe(true)
  })

  it('defaults session.user.isAdmin to false when no rule matches', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes', algorithm: 'HS256' },
      plugins: [roles({ adminRoles: ['root'], adminUserIds: ['other'], defaultRole: 'user' })],
    })

    const user = await auth.adapter.createUser({ id: 'plain-user', email: 'plain@example.com', role: 'user' })
    const token = (await auth.issueSession(user.id)).token
    const session = await auth.validateSession(token)

    expect(session?.user?.role).toBe('user')
    expect(session?.user?.isAdmin).toBe(false)
    expect(auth.isAdmin(user)).toBe(false)
  })

  it('does not assign a role or isAdmin on sign-in without the plugin', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(), providers: [mockProvider], jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
    })
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}&redirect=false`)
    await bindOAuthCallback(auth, request)
    const response = await handleCallback(request, auth, 'mock')
    expect(response.status).toBe(200)
    const { user } = await response.json()
    expect(user).not.toHaveProperty('role')
    expect(user).not.toHaveProperty('isAdmin')
    const stored = await auth.adapter.getUser(user.id)
    expect(stored?.role).toBeUndefined()
    const session = await auth.validateSession((await auth.issueSession(user.id)).token)
    expect(session?.user).not.toHaveProperty('isAdmin')
  })

  it('lets the app override the initial role and keeps the configured role lists', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [mockProvider],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
      plugins: [roles({ defaultRole: 'guest', adminRoles: ['operator'] })],
      hooks: { onCreateUser: () => ({ role: 'operator' }) },
    })
    const request = new Request(`http://localhost/api/auth/callback/mock?code=c&state=${STATE}&redirect=false`)
    await bindOAuthCallback(auth, request)
    const response = await handleCallback(request, auth, 'mock')
    expect(await response.json()).toMatchObject({ user: { role: 'operator', isAdmin: true } })
    expect(auth.roles.adminRoles).toEqual(['operator'])
  })

  it.each([
    [{ defaultRole: '' }, 'defaultRole'],
    [{ adminRoles: [false] }, 'adminRoles'],
    [{ adminUserIds: 'user' }, 'adminUserIds'],
  ])('rejects invalid roles options %j', (option, key) => {
    expect(() => createAuth({
      adapter: MemoryAdapter(), providers: [], plugins: [roles(option as Parameters<typeof roles>[0])],
    })).toThrow(`Plugin "roles" ${key}`)
  })
})

import { decodeJwt } from 'jose'
import { describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters/memory'
import { createAuth, createHandler } from '../../src'

const create = () => createAuth({
  adapter: MemoryAdapter(),
  providers: [],
  jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
  trustedOrigins: ['https://app.test'],
})

describe('session revocation', () => {
  it('starts at version 0 and invalidates earlier sessions on revocation', async () => {
    const auth = create()
    const user = await auth.adapter.createUser({})
    const token = (await auth.issueSession(user.id)).token
    expect(decodeJwt(token).sessionVersion).toBe(0)
    expect((await auth.validateSession(token))?.user?.id).toBe(user.id)
    expect(await auth.refreshSession(token)).not.toBeNull()

    expect(await auth.revokeSessions(user.id)).toBe(true)
    expect(await auth.validateSession(token)).toBeNull()
    expect(await auth.refreshSession(token)).toBeNull()
    const replacement = (await auth.issueSession(user.id)).token
    expect(decodeJwt(replacement).sessionVersion).toBe(1)
    expect(await auth.validateSession(replacement)).not.toBeNull()
    expect(await auth.revokeSessions('not-found')).toBe(false)
  })

  it('only revokes all sessions when requested by an authenticated user', async () => {
    const auth = create()
    const user = await auth.adapter.createUser({ sessionVersion: 0 })
    const other = await auth.adapter.createUser({})
    const tokens = await Promise.all([auth.issueSession(user.id).then(session => session.token), auth.issueSession(user.id).then(session => session.token), auth.issueSession(other.id).then(session => session.token)])
    const handler = createHandler(auth)
    const signOut = (everywhere: boolean, token?: string, origin = 'https://app.test') => handler(new Request(
      `https://app.test/api/auth/signout${everywhere ? '?everywhere=true' : ''}`,
      {
        method: 'POST',
        headers: { Origin: origin, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      },
    ))

    expect((await signOut(false, tokens[0])).status).toBe(200)
    expect(await auth.validateSession(tokens[1]!)).not.toBeNull()
    expect((await signOut(true)).status).toBe(401)
    expect((await signOut(true, tokens[0], 'https://other.test')).status).toBe(403)
    expect((await signOut(true, tokens[0])).status).toBe(200)
    expect(await auth.validateSession(tokens[0]!)).toBeNull()
    expect(await auth.validateSession(tokens[1]!)).toBeNull()
    expect(await auth.validateSession(tokens[2]!)).not.toBeNull()

    const revoke = auth.adapter.incrementSessionVersion
    vi.spyOn(auth.adapter, 'incrementSessionVersion').mockImplementationOnce(async (id) => {
      await auth.adapter.deleteUser(id)
      return revoke(id)
    })
    expect((await signOut(true, tokens[2])).status).toBe(401)
  })

  it('does not let a refresh in progress cross a session-version bump', async () => {
    const adapter = MemoryAdapter()
    const auth = createAuth({ adapter, providers: [], jwt: { secret: 'test-auth-secret-at-least-32-bytes' } })
    const user = await auth.adapter.createUser({ sessionVersion: 0 })
    const original = (await auth.issueSession(user.id)).token
    const getUser = adapter.getUser
    const load = vi.spyOn(adapter, 'getUser').mockImplementationOnce(async (id) => {
      const snapshot = await getUser(id)
      await auth.revokeSessions(id)
      return snapshot
    })

    const refreshed = await auth.refreshSession(original)
    expect(load).toHaveBeenCalledTimes(1)
    expect(decodeJwt(refreshed!.token).sessionVersion).toBe(0)
    expect(await auth.validateSession(refreshed!.token)).toBeNull()
  })
})

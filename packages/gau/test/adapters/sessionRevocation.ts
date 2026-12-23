import type { Adapter } from '../../src'
import { decodeJwt } from 'jose'
import { expect, it } from 'vite-plus/test'
import { createAuth } from '../../src'

export function sessionRevocationTests(getAdapter: () => Adapter) {
  const setup = (adapter: Adapter) =>
    createAuth({
      adapter,
      providers: [],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
    })

  it('atomically increments the session version and invalidates older tokens', async () => {
    const auth = setup(getAdapter())
    const user = await auth.adapter.createUser({})
    const old = (await auth.issueSession(user.id)).token
    expect(decodeJwt(old).sessionVersion).toBe(0)
    expect(await auth.validateSession(old)).not.toBeNull()
    expect(await Promise.all([auth.revokeSessions(user.id), auth.revokeSessions(user.id)])).toEqual([true, true])
    expect(await auth.validateSession(old)).toBeNull()
    expect(await auth.refreshSession(old)).toBeNull()
    const fresh = (await auth.issueSession(user.id)).token
    expect(decodeJwt(fresh).sessionVersion).toBe(2)
    expect((await auth.validateSession(fresh))?.user?.id).toBe(user.id)
    expect(await auth.refreshSession(fresh)).not.toBeNull()
  })
}

import type { Adapter } from '../../src'
import { describe, expect, it } from 'vite-plus/test'
import { createAuth } from '../../src/core/createAuth'
import { GitHub, Google, Steam } from '../../src/oauth'
import { linkAccount } from './accounts'

export function unlinkTests(getAdapter: () => Adapter, getOtherAdapter: () => Adapter) {
  const providers = () => [
    GitHub({ clientId: 'id', clientSecret: 'secret' }),
    Google({ clientId: 'id', clientSecret: 'secret' }),
    Steam({ linkOnly: true }),
  ]

  describe('atomic unlink', () => {
    it('protects ownership, missing accounts, last account and last usable login', async () => {
      const adapter = getAdapter()
      const owner = await adapter.createUser({ email: 'owner@example.com', emailVerified: true })
      const other = await adapter.createUser({})
      await linkAccount(adapter, { userId: owner.id, provider: 'github', providerAccountId: 'gh' })
      const options = {
        userId: owner.id,
        provider: 'github',
        providerAccountId: 'gh',
        loginProviders: ['github', 'google'],
      }
      expect(await adapter.unlinkAccount({ ...options, userId: other.id })).toBe('not_found')
      expect(await adapter.unlinkAccount({ ...options, providerAccountId: 'missing' })).toBe('not_found')
      expect(await adapter.unlinkAccount(options)).toBe('last_account')
      await linkAccount(adapter, { userId: owner.id, provider: 'steam', providerAccountId: 'steam' })
      await linkAccount(adapter, { userId: owner.id, provider: 'removed', providerAccountId: 'removed' })
      expect(await adapter.unlinkAccount(options)).toBe('last_login')
      expect(await adapter.getUser(owner.id)).toMatchObject({ email: 'owner@example.com', emailVerified: true })
      await linkAccount(adapter, { userId: owner.id, provider: 'google', providerAccountId: 'gg' })
      expect(await adapter.unlinkAccount(options)).toBe('unlinked')
      expect(await adapter.getUser(owner.id)).toMatchObject({ email: 'owner@example.com', emailVerified: false })
      expect((await adapter.getAccounts(owner.id)).map((account) => account.provider).sort()).toEqual([
        'google',
        'removed',
        'steam',
      ])
    })

    it('allows removing a link-only or unconfigured account, but never the last account', async () => {
      const adapter = getAdapter()
      const user = await adapter.createUser({})
      await linkAccount(adapter, { userId: user.id, provider: 'removed', providerAccountId: 'old' })
      await linkAccount(adapter, { userId: user.id, provider: 'steam', providerAccountId: 'steam' })
      expect(
        await adapter.unlinkAccount({
          userId: user.id,
          provider: 'removed',
          providerAccountId: 'old',
          loginProviders: [],
        }),
      ).toBe('unlinked')
      expect(
        await adapter.unlinkAccount({
          userId: user.id,
          provider: 'steam',
          providerAccountId: 'steam',
          loginProviders: [],
        }),
      ).toBe('last_account')
    })

    it('preserves a usable login across two concurrent auth instances sharing storage', async () => {
      const adapter = getAdapter()
      const otherAdapter = getOtherAdapter()
      const jwt = { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' } as const
      const first = createAuth({ adapter, providers: providers(), jwt })
      const second = createAuth({ adapter: otherAdapter, providers: providers(), jwt })
      const user = await adapter.createUser({})
      await linkAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'gh' })
      await linkAccount(adapter, { userId: user.id, provider: 'google', providerAccountId: 'gg' })
      await linkAccount(adapter, { userId: user.id, provider: 'steam', providerAccountId: 'steam' })
      const results = await Promise.allSettled([
        first.unlinkAccount(user.id, 'github'),
        second.unlinkAccount(user.id, 'google'),
      ])
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter((result) => result.status === 'rejected')).toEqual([
        expect.objectContaining({ reason: expect.objectContaining({ code: 'CANNOT_UNLINK_LAST_LOGIN' }) }),
      ])
      const remaining = await adapter.getAccounts(user.id)
      expect(remaining).toHaveLength(2)
      expect(
        remaining.filter((account) => account.provider === 'github' || account.provider === 'google'),
      ).toHaveLength(1)
    })

    it('preserves the last account across concurrent adapter calls', async () => {
      const adapter = getAdapter()
      const user = await adapter.createUser({})
      await linkAccount(adapter, { userId: user.id, provider: 'steam', providerAccountId: 'one' })
      await linkAccount(adapter, { userId: user.id, provider: 'removed', providerAccountId: 'two' })
      const results = await Promise.all([
        adapter.unlinkAccount({ userId: user.id, provider: 'steam', providerAccountId: 'one', loginProviders: [] }),
        getOtherAdapter().unlinkAccount({
          userId: user.id,
          provider: 'removed',
          providerAccountId: 'two',
          loginProviders: [],
        }),
      ])
      expect(results.sort()).toEqual(['last_account', 'unlinked'])
      expect(await adapter.getAccounts(user.id)).toHaveLength(1)
    })
  })
}

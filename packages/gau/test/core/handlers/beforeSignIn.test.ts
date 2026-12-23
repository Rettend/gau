import { describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters/memory'
import { createAuth } from '../../../src'
import { applySignIn } from '../../../src/core/handlers/signIn'
import { createUserWithAccount, linkAccount } from '../../adapters/accounts'

describe('onBeforeSignIn', () => {
  const request = new Request('https://auth.test/api/auth/callback/mock')
  const profile = { id: 'alice', name: 'Alice', email: 'alice@example.com', emailVerified: true, avatar: null, raw: {} }
  const oauth = { request, method: 'oauth' as const, tokens: {}, accountTokens: { accessToken: 'replacement' }, providerId: 'mock', providerUser: profile }

  it.each(['create', 'autoLink', 'signIn', 'link'] as const)('refuses %s before persisting a change', async (action) => {
    const adapter = MemoryAdapter()
    const onBeforeSignIn = vi.fn(() => ({ allow: false as const }))
    const onBeforeLinkAccount = vi.fn()
    const auth = createAuth({ adapter, providers: [], hooks: { onBeforeSignIn, onBeforeLinkAccount } })
    const user = action === 'create' ? null : await adapter.createUser({ email: profile.email, emailVerified: true })
    if (action === 'signIn')
      await linkAccount(adapter, { userId: user!.id, provider: 'mock', providerAccountId: 'alice', accessToken: 'original' })
    await expect(applySignIn(auth, { ...oauth, sessionUser: action === 'link' ? user : null })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(onBeforeSignIn).toHaveBeenCalledExactlyOnceWith({ request, action, method: 'oauth', user, providerId: 'mock', verifiedEmail: profile.email })
    expect(onBeforeLinkAccount).not.toHaveBeenCalled()
    expect(await adapter.getUserByEmail(profile.email)).toEqual(user)
    if (user)
      expect((await adapter.getAccounts(user.id)).map(a => a.accessToken)).toEqual(action === 'signIn' ? ['original'] : [])
  })

  it('keeps the previous credentials when the approved role changes before the write', async () => {
    const adapter = MemoryAdapter()
    const user = await createUserWithAccount(adapter, { role: 'member' }, { provider: 'mock', providerAccountId: 'alice', accessToken: 'original' })
    const auth = createAuth({
      adapter, providers: [],
      hooks: {
        async onBeforeSignIn({ user }) {
          if (user?.role !== 'member') return { allow: false }
          await adapter.updateUser({ id: user.id, role: 'blocked' })
        },
      },
    })
    await expect(applySignIn(auth, oauth)).rejects.toMatchObject({ code: 'SESSION_INVALID' })
    expect(await adapter.getAccounts(user.id)).toMatchObject([{ accessToken: 'original' }])
    expect(await adapter.getUser(user.id)).toMatchObject({ role: 'blocked', email: null })
  })

  it('allows a plugin to deny a returning email sign-in before application hooks run', async () => {
    const adapter = MemoryAdapter()
    const user = await createUserWithAccount(adapter, { email: profile.email, emailVerified: true }, { provider: 'email', providerAccountId: profile.email })
    const deny = vi.fn(() => ({ allow: false as const }))
    const onBeforeSignIn = vi.fn()
    const auth = createAuth({ adapter, providers: [], plugins: [{ id: 'policy', hooks: { onBeforeSignIn: deny } }], hooks: { onBeforeSignIn } })
    await expect(applySignIn(auth, {
      request, method: 'email', providerId: 'email', providerUser: { ...profile, id: profile.email },
    })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(deny).toHaveBeenCalledWith(expect.objectContaining({ action: 'signIn', user, method: 'email' }))
    expect(onBeforeSignIn).not.toHaveBeenCalled()
  })

  it('withholds unverified addresses and fails closed on errors', async () => {
    const adapter = MemoryAdapter()
    const guard = vi.fn(() => { throw new Error('unavailable') })
    const auth = createAuth({ adapter, providers: [], hooks: { onBeforeSignIn: guard } })
    await expect(applySignIn(auth, { ...oauth, providerUser: { ...profile, emailVerified: false } }))
      .rejects.toMatchObject({ code: 'AUTH_HOOK_FAILED' })
    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ verifiedEmail: null }))
    expect(await adapter.getUserByAccount('mock', profile.id)).toBeNull()
  })
})

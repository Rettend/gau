import type { AuthHooks } from '../../../src'
import { describe, expect, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../../src/adapters/memory'
import { createAuth } from '../../../src/core/createAuth'
import { applySignIn, resolveSignIn } from '../../../src/core/handlers/signIn'
import { createUserWithAccount } from '../../adapters/accounts'

describe('resolveSignIn', () => {
  const verified = { id: 'verified-user', email: 'person@example.com', emailVerified: true, sessionVersion: 0 }
  const unverified = { ...verified, emailVerified: false }
  const other = { id: 'other-user', email: 'other@example.com', sessionVersion: 0 }
  const defaults = {
    profile: { id: 'provider-id', email: 'person@example.com', emailVerified: true },
    accountOwner: null,
    emailOwner: null,
    sessionUser: null,
    providerId: 'oauth',
    allowEmailAutoLink: true,
    policy: { byVerifiedEmail: true, allowDifferentEmails: true, updateUserInfoOnLink: false },
  }

  it.each([
    ['uses an existing account over an email match', { accountOwner: other, emailOwner: verified }, { kind: 'existing', user: other }],
    ['links a verified email when allowed', { emailOwner: verified }, { kind: 'link', user: verified }],
    ['rejects a verified email match when disabled', {
      emailOwner: verified, policy: { ...defaults.policy, byVerifiedEmail: false },
    }, { kind: 'reject', code: 'EMAIL_ALREADY_EXISTS' }],
    ['respects a provider opt-out', { emailOwner: verified, allowEmailAutoLink: false }, { kind: 'reject', code: 'EMAIL_ALREADY_EXISTS' }],
    ['does not link a second account of the provider by verified email', {
      emailOwner: verified, existingAccount: { userId: verified.id, provider: 'oauth', providerAccountId: 'first-account' },
    }, { kind: 'reject', code: 'EMAIL_ALREADY_EXISTS' }],
    ['does not link to an unverified user email', { emailOwner: unverified }, { kind: 'reject', code: 'EMAIL_ALREADY_EXISTS' }],
    ['refuses an unverified provider email that belongs to a user', {
      emailOwner: verified, profile: { ...defaults.profile, emailVerified: false },
    }, { kind: 'reject', code: 'EMAIL_ALREADY_EXISTS', message: 'Sign in to the existing account and link this provider.' }],
    ['rejects a provider identity already owned by another user', {
      sessionUser: verified, accountOwner: other,
    }, { kind: 'reject', code: 'ACCOUNT_ALREADY_LINKED' }],
    ['accepts an explicit link to the signed-in account', { sessionUser: verified }, { kind: 'link', user: verified }],
    ['creates a new user when no user matches', {}, { kind: 'create' }],
  ] as const)('%s', (_name, overrides, expected) => {
    expect(resolveSignIn({ ...defaults, ...overrides })).toMatchObject(expected)
  })
})

describe('applySignIn', () => {
  const email = 'person@example.com'
  const identity = { provider: 'oauth', providerAccountId: 'subject', accessToken: 'original' }
  const context = {
    method: 'oauth' as const, request: new Request('https://app.test/callback'), providerId: identity.provider,
    providerUser: { id: identity.providerAccountId, email, emailVerified: true, name: 'Owner', avatar: null, raw: {} },
    tokens: { accessToken: 'new' }, accountTokens: { accessToken: 'new' },
  }
  function setup(more: AuthHooks = {}, generateUserId?: () => string) {
    const onBeforeLinkAccount = vi.fn<NonNullable<AuthHooks['onBeforeLinkAccount']>>()
    const onAfterLinkAccount = vi.fn<NonNullable<AuthHooks['onAfterLinkAccount']>>()
    const onCreateUser = vi.fn<NonNullable<AuthHooks['onCreateUser']>>()
    const hooks = { onBeforeLinkAccount, onAfterLinkAccount, onCreateUser }
    const adapter = MemoryAdapter()
    const auth = createAuth({ adapter, generateUserId, providers: [], hooks: { ...more, ...hooks }, jwt: { secret: 'test-auth-secret-at-least-32-bytes' } })
    return { adapter, auth, hooks }
  }

  it('refuses auto-linking if the matching email loses verification during the guard', async () => {
    const { auth, hooks } = setup()
    const user = await auth.adapter.createUser({ email, emailVerified: true })
    hooks.onBeforeLinkAccount.mockImplementationOnce(async () => {
      await auth.adapter.updateUser({ id: user.id, emailVerified: false })
    })
    await expect(applySignIn(auth, context)).rejects.toMatchObject({ code: 'SESSION_INVALID' })
    expect(await auth.adapter.getAccounts(user.id)).toEqual([])
    expect((await auth.adapter.getUser(user.id))?.emailVerified).toBe(false)
    expect(hooks.onAfterLinkAccount).not.toHaveBeenCalled()
  })

  it('reports an email claimed during an explicit link without committing the account', async () => {
    const { auth, hooks } = setup()
    const sessionUser = await auth.adapter.createUser({})
    hooks.onBeforeLinkAccount.mockImplementationOnce(async () => {
      await auth.adapter.createUser({ email })
    })
    await expect(applySignIn(auth, { ...context, sessionUser })).rejects.toMatchObject({ code: 'EMAIL_ALREADY_EXISTS' })
    expect(await auth.adapter.getAccounts(sessionUser.id)).toEqual([])
    expect(await auth.adapter.getUser(sessionUser.id)).toEqual(sessionUser)
    expect(hooks.onAfterLinkAccount).not.toHaveBeenCalled()
  })

  it('reports an email taken during creation without leaving an orphan identity', async () => {
    const { auth, hooks } = setup()
    hooks.onCreateUser.mockImplementationOnce(async () => {
      await auth.adapter.createUser({ email })
    })
    await expect(applySignIn(auth, context)).rejects.toMatchObject({ code: 'EMAIL_ALREADY_EXISTS' })
    expect(await auth.adapter.getUserByAccount(identity.provider, identity.providerAccountId)).toBeNull()
    expect(hooks.onAfterLinkAccount).not.toHaveBeenCalled()
  })

  it('never promotes an email changed after the provider identity was read', async () => {
    const { auth, adapter, hooks } = setup()
    const user = await createUserWithAccount(auth.adapter, { email, emailVerified: false }, identity)
    const commit = adapter.commitSignIn
    vi.spyOn(adapter, 'commitSignIn').mockImplementationOnce(async options => {
      await auth.adapter.updateUser({ id: user.id, email: 'different@example.com' })
      return commit(options)
    })
    await expect(applySignIn(auth, context)).rejects.toMatchObject({ code: 'SESSION_INVALID' })
    expect(await auth.adapter.getUser(user.id)).toMatchObject({ email: 'different@example.com', emailVerified: false })
    expect(await auth.adapter.getAccounts(user.id)).toMatchObject([identity])
    expect(hooks.onAfterLinkAccount).not.toHaveBeenCalled()
  })

  it('signs in without the address when another user takes it before the write', async () => {
    const { auth, adapter } = setup()
    const user = await createUserWithAccount(adapter, {}, identity)
    const commit = adapter.commitSignIn
    vi.spyOn(adapter, 'commitSignIn').mockImplementationOnce(async (write) => {
      await adapter.createUser({ email })
      return commit(write)
    })
    expect(await applySignIn(auth, context)).toMatchObject({ created: false, user: { id: user.id, email: null } })
    expect(await adapter.getAccounts(user.id)).toMatchObject([{ accessToken: 'new' }])
  })

  it.each([
    ['saves', { email: null }],
    ['verifies', { email, emailVerified: false }],
  ])('finishes both of two sign-ins when each %s the email', async (_name, data) => {
    const { auth, adapter } = setup()
    const user = await createUserWithAccount(adapter, data, identity)
    const commit = adapter.commitSignIn
    vi.spyOn(adapter, 'commitSignIn').mockImplementationOnce(async (write) => {
      expect(await applySignIn(auth, context)).toMatchObject({ user: { id: user.id, email, emailVerified: true } })
      return commit(write)
    })
    const result = await applySignIn(auth, { ...context, accountTokens: { accessToken: 'later' } })
    expect(result).toMatchObject({ created: false, user: { id: user.id, email, emailVerified: true } })
    expect(await adapter.getAccounts(user.id)).toMatchObject([{ accessToken: 'later' }])
  })

  it.each([{ role: 'blocked' }, { sessionVersion: 1 }])('refuses the retry after %o', async (change) => {
    const { auth, adapter } = setup()
    const user = await createUserWithAccount(adapter, { email, emailVerified: false }, identity)
    const commit = adapter.commitSignIn
    vi.spyOn(adapter, 'commitSignIn').mockImplementationOnce(async (write) => {
      if (change.role) await adapter.updateUser({ id: user.id, emailVerified: true, role: change.role })
      else await auth.revokeSessions(user.id)
      return commit(write)
    })
    await expect(applySignIn(auth, context)).rejects.toMatchObject({ code: 'SESSION_INVALID' })
  })

  it('rejects a version bump during the link guard', async () => {
    const { auth, hooks } = setup()
    const sessionUser = await auth.adapter.createUser({ email, sessionVersion: 0 })
    hooks.onBeforeLinkAccount.mockImplementationOnce(async () => {
      await auth.revokeSessions(sessionUser.id)
    })
    await expect(applySignIn(auth, { ...context, sessionUser })).rejects.toMatchObject({ code: 'SESSION_INVALID' })
    expect(await auth.adapter.getAccounts(sessionUser.id)).toEqual([])
    expect(hooks.onAfterLinkAccount).not.toHaveBeenCalled()
  })

  it('keeps the approved version if an observer revokes sessions after the write', async () => {
    const { auth, hooks } = setup()
    const user = await createUserWithAccount(auth.adapter, { email, sessionVersion: 4 }, identity)
    hooks.onAfterLinkAccount.mockImplementationOnce(async () => {
      await auth.revokeSessions(user.id)
    })
    expect(await applySignIn(auth, context)).toMatchObject({ user: { id: user.id, sessionVersion: 4 } })
    expect((await auth.adapter.getUser(user.id))?.sessionVersion).toBe(5)
  })

  it('finishes both of two first sign-ins that run at once', async () => {
    const { auth, adapter, hooks } = setup()
    hooks.onCreateUser.mockImplementationOnce(async () => {
      expect(await applySignIn(auth, context)).toMatchObject({ created: true })
    })
    const result = await applySignIn(auth, { ...context, accountTokens: { accessToken: 'later' } })
    const user = await adapter.getUserByAccount(identity.provider, identity.providerAccountId)
    expect(result).toEqual({ user, created: false })
    expect(await adapter.getAccounts(user!.id)).toMatchObject([{ accessToken: 'later' }])
    expect(hooks.onAfterLinkAccount.mock.calls.map(([{ action, userId }]) => [action, userId])).toEqual([['link', user!.id], ['update', user!.id]])
  })

  it('creates the user with an ID from generateUserId', async () => {
    const { adapter, auth, hooks } = setup({}, () => 'user_1')
    expect(await applySignIn(auth, context)).toMatchObject({ created: true, user: { id: 'user_1' } })
    expect(hooks.onBeforeLinkAccount).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user_1' }))
    expect(await adapter.getAccounts('user_1')).toHaveLength(1)
  })

  it('does not sign in to a user that onBeforeSignIn has not seen', async () => {
    const { adapter, auth, hooks } = setup({ onBeforeSignIn: ({ user }) => ({ allow: user?.role !== 'blocked' }) })
    hooks.onCreateUser.mockImplementationOnce(async () => {
      await createUserWithAccount(adapter, { role: 'blocked' }, identity)
    })
    await expect(applySignIn(auth, context)).rejects.toMatchObject({ code: 'ACCOUNT_ALREADY_LINKED' })
  })
})

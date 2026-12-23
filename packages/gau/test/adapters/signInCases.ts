import type { Adapter, SignInWrite, User } from '../../src'
import assert from 'node:assert/strict'
import { createUserWithAccount, linkAccount } from './accounts'

const identity = {
  provider: 'github',
  providerAccountId: 'original',
  accessToken: 'access',
  refreshToken: 'refresh',
  expiresAt: 123,
}
const backup = { provider: 'google', providerAccountId: 'backup' }
const loginProviders = ['github', 'google', 'email']
const email = 'owner@example.com'
const login = { provider: 'email', providerAccountId: email, type: 'email' }
const verified = { update: { emailVerified: true }, claimEmail: email }
const promoted = { update: { email, emailVerified: true }, claimEmail: email }

type Options = Partial<Pick<SignInWrite, 'update' | 'claimEmail'>>
const link = (expected: User, account: SignInWrite['account'], options?: Options): SignInWrite => ({
  expected,
  account,
  isNewAccount: true,
  update: {},
  claimEmail: null,
  ...options,
})
const signIn = (expected: User, account: SignInWrite['account'], options?: Options): SignInWrite => ({
  ...link(expected, account, options),
  isNewAccount: false,
})

async function account(adapter: Adapter, userId: string, provider = identity.provider) {
  const found = (await adapter.getAccounts(userId)).find((acc) => acc.provider === provider)
  assert.ok(found)
  return found
}

function saved(result: User | 'conflict'): User {
  assert.ok(result !== 'conflict')
  return result
}

function oneWinner(results: (User | 'conflict')[]) {
  assert.equal(results.filter((result) => result === 'conflict').length, results.length - 1)
}

/** Each case gets two adapters for one database, as if two servers used it. */
export const signInCases: Record<string, (adapter: Adapter, other: Adapter) => Promise<void>> = {
  async 'commits the account and the user fields together'(adapter) {
    const user = await adapter.createUser({ sessionVersion: 4, role: 'member' })
    const linked = saved(
      await adapter.commitSignIn(link(user, identity, { ...promoted, update: { ...promoted.update, name: 'Owner' } })),
    )
    assert.equal(linked.id, user.id)
    assert.equal(linked.email, email)
    assert.equal(linked.emailVerified, true)
    assert.equal(linked.name, 'Owner')
    assert.equal(linked.sessionVersion, 4)
    assert.equal(linked.role, 'member')
    assert.deepEqual(await adapter.getUserByAccount(identity.provider, identity.providerAccountId), linked)
    assert.deepEqual(await adapter.getUserByEmail(email), linked)
    const stored = await account(adapter, user.id)
    assert.equal(stored.type, 'oauth')
    assert.equal(stored.refreshToken, identity.refreshToken)
    assert.equal(stored.expiresAt, identity.expiresAt)
  },

  async 'keeps omitted token fields and clears null ones'(adapter) {
    const user = await createUserWithAccount(adapter, {}, { ...identity, scope: 'read' })
    const { provider, providerAccountId } = identity
    saved(
      await adapter.commitSignIn(
        signIn(user, { provider, providerAccountId, accessToken: 'next', refreshToken: undefined, expiresAt: null }),
      ),
    )
    const updated = await account(adapter, user.id)
    assert.equal(updated.accessToken, 'next')
    assert.equal(updated.refreshToken, 'refresh')
    assert.equal(updated.expiresAt ?? null, null)
    assert.equal(updated.scope, 'read')
    const current = await adapter.getUser(user.id)
    saved(await adapter.commitSignIn(signIn(current!, { provider, providerAccountId })))
    assert.deepEqual(await account(adapter, user.id), updated)
  },

  async 'writes nothing if the user changed, was signed out everywhere or was deleted'(adapter, other) {
    const user = await createUserWithAccount(adapter, { email, emailVerified: true, role: 'member' }, backup)
    const rejected = async () => {
      const before = await adapter.getUserAndAccounts(user.id)
      assert.equal(await adapter.commitSignIn(link(user, identity, verified)), 'conflict')
      assert.equal(await adapter.commitSignIn(signIn(user, { ...backup, accessToken: 'late' }, verified)), 'conflict')
      assert.deepEqual(await adapter.getUserAndAccounts(user.id), before)
      assert.equal(await adapter.getUserByAccount(identity.provider, identity.providerAccountId), null)
    }
    await other.updateUser({ id: user.id, email: 'changed@example.com', emailVerified: true })
    await rejected()
    await other.updateUser({ id: user.id, email, emailVerified: false })
    await rejected()
    await other.updateUser({ id: user.id, emailVerified: true, role: 'blocked' })
    await rejected()
    await other.updateUser({ id: user.id, role: 'member' })
    assert.equal(await other.incrementSessionVersion(user.id), true)
    await rejected()
    await other.deleteUser(user.id)
    await rejected()
    assert.equal(await other.incrementSessionVersion(user.id), false)
  },

  async 'refuses to give a user the email login of another user'(adapter) {
    const owner = await adapter.createUser({ email: 'first@example.com' })
    await linkAccount(adapter, { ...login, userId: owner.id })
    const id = crypto.randomUUID()
    await assert.rejects(adapter.createUser({ id, email: ' OWNER@EXAMPLE.COM ' }), /already exists/)
    assert.equal(await adapter.getUser(id), null)
    const user = await adapter.createUser({ email: 'second@example.com', name: 'Second' })
    await assert.rejects(adapter.updateUser({ id: user.id, email, name: 'Changed' }), /already exists/)
    assert.deepEqual(await adapter.getUser(user.id), user)
    assert.equal((await adapter.updateUser({ id: owner.id, email })).email, email)
  },

  async 'gives an address to one of a new user and an email login'(adapter, other) {
    const user = await adapter.createUser({})
    const [created, linked] = await Promise.allSettled([
      other.createUser({ email }),
      adapter.commitSignIn(link(user, login, { claimEmail: email })),
    ])
    const loginSaved = linked.status === 'fulfilled' && linked.value !== 'conflict'
    assert.notEqual(created.status === 'fulfilled', loginSaved)
  },

  async 'stores an explicit null for the verification of an email'(adapter) {
    const user = await adapter.createUser({ email, emailVerified: true })
    assert.equal((await adapter.updateUser({ id: user.id, email, emailVerified: null })).emailVerified, null)
  },

  async 'ignores the session version in ordinary updates'(adapter) {
    const user = await adapter.createUser({})
    assert.equal(user.sessionVersion, 0)
    await adapter.incrementSessionVersion(user.id)
    const update = { id: user.id, sessionVersion: 0, name: 'ordinary update' }
    assert.equal((await adapter.updateUser(update)).sessionVersion, 1)
  },

  async 'signs in with new tokens after a rotation, and refuses the older rotation'(adapter, other) {
    const user = await createUserWithAccount(adapter, {}, identity)
    const original = await account(adapter, user.id)
    assert.equal(
      await other.rotateAccount(original, { ...original, accessToken: 'rotated', refreshToken: 'rotated' }),
      true,
    )
    const { provider, providerAccountId } = identity
    const signedIn = saved(
      await adapter.commitSignIn(
        signIn(user, { provider, providerAccountId, accessToken: 'sign-in', expiresAt: null }),
      ),
    )
    const stored = await account(adapter, user.id)
    assert.equal(stored.accessToken, 'sign-in')
    assert.equal(stored.refreshToken, 'rotated')
    saved(await adapter.commitSignIn(signIn(signedIn, { ...identity, accessToken: 'newest', refreshToken: 'newest' })))
    assert.equal(await other.rotateAccount(stored, { ...stored, accessToken: 'late', refreshToken: 'late' }), false)
    assert.equal((await account(adapter, user.id)).refreshToken, 'newest')
  },

  async 'lets two sign-ins and a token rotation run at once'(adapter, other) {
    const user = await createUserWithAccount(adapter, {}, identity)
    const original = await account(adapter, user.id)
    const [first, second] = await Promise.all([
      adapter.commitSignIn(signIn(user, { ...identity, accessToken: 'first', refreshToken: 'first' })),
      other.commitSignIn(signIn(user, { ...identity, accessToken: 'second', refreshToken: 'second' })),
      other.rotateAccount(original, { ...original, accessToken: 'rotated', refreshToken: 'rotated' }),
    ])
    assert.equal(saved(first).id, user.id)
    assert.equal(saved(second).id, user.id)
    const stored = await account(adapter, user.id)
    assert.ok(['first', 'second'].includes(stored.accessToken!))
    assert.equal(stored.refreshToken, stored.accessToken)
  },

  async 'keeps verification bound to its address when a profile edit races a sign-in'(adapter, other) {
    const user = await createUserWithAccount(adapter, { email, emailVerified: false }, identity)
    await Promise.all([
      adapter.commitSignIn(signIn(user, identity, verified)),
      other.updateUser({ id: user.id, email: 'changed@example.com' }),
    ])
    const result = await adapter.getUser(user.id)
    assert.equal(result?.email, 'changed@example.com')
    assert.equal(result?.emailVerified, false)
    await adapter.updateUser({ id: user.id, emailVerified: true })
    const same = await adapter.updateUser({ id: user.id, email: ' CHANGED@EXAMPLE.COM ' })
    assert.equal(same.emailVerified, true)
  },

  async 'keeps a role change or a revocation that races a sign-in'(adapter, other) {
    const user = await createUserWithAccount(adapter, { role: 'member' }, identity)
    const [, blocked, revoked] = await Promise.all([
      adapter.commitSignIn(signIn(user, identity)),
      other.updateUser({ id: user.id, role: 'blocked' }),
      other.incrementSessionVersion(user.id),
    ])
    assert.equal(blocked.role, 'blocked')
    assert.equal(revoked, true)
    const result = await adapter.getUser(user.id)
    assert.equal(result?.role, 'blocked')
    assert.equal(result?.sessionVersion, 1)
  },

  async 'refuses a stale sign-in and rotation after an unlink and a new owner'(adapter, other) {
    const user = await createUserWithAccount(adapter, { email, emailVerified: false }, identity)
    await linkAccount(adapter, { ...backup, userId: user.id })
    const original = await account(adapter, user.id)
    const late = signIn(user, { ...identity, accessToken: 'late' }, verified)
    const rotate = () => adapter.rotateAccount(original, { ...original, accessToken: 'late' })
    assert.equal(await other.unlinkAccount({ ...original, loginProviders }), 'unlinked')
    assert.equal(await adapter.commitSignIn(late), 'conflict')
    assert.equal(await rotate(), false)
    const newOwner = await createUserWithAccount(other, {}, identity)
    assert.equal(await adapter.commitSignIn(late), 'conflict')
    assert.equal(await rotate(), false)
    assert.equal((await account(adapter, newOwner.id)).accessToken, identity.accessToken)
    assert.equal((await adapter.getUser(user.id))?.emailVerified, false)
  },

  async 'never restores verification after a concurrent unlink'(adapter, other) {
    const user = await createUserWithAccount(adapter, { email, emailVerified: false }, identity)
    await linkAccount(adapter, { ...backup, userId: user.id })
    const [, removed] = await Promise.all([
      adapter.commitSignIn(signIn(user, identity, verified)),
      other.unlinkAccount({ ...identity, userId: user.id, loginProviders }),
    ])
    assert.equal(removed, 'unlinked')
    assert.equal((await adapter.getUser(user.id))?.emailVerified, false)
    assert.equal(await adapter.getUserByAccount(identity.provider, identity.providerAccountId), null)
  },

  async 'keeps a usable login when a link races an unlink'(adapter, other) {
    const user = await createUserWithAccount(adapter, {}, identity)
    const [linked, removed] = await Promise.all([
      adapter.commitSignIn(link(user, backup)),
      other.unlinkAccount({ ...identity, userId: user.id, loginProviders }),
    ])
    assert.equal(saved(linked).id, user.id)
    assert.ok(removed === 'unlinked' || removed === 'last_account')
    const providers = (await adapter.getAccounts(user.id)).map((acc) => acc.provider).sort()
    assert.deepEqual(providers, removed === 'unlinked' ? ['google'] : ['github', 'google'])
  },

  async 'does not auto-link after an unlink cleared the verification'(adapter, other) {
    const user = await createUserWithAccount(adapter, { email, emailVerified: true }, backup)
    await linkAccount(adapter, { ...identity, userId: user.id })
    await other.unlinkAccount({ ...identity, userId: user.id, loginProviders })
    const third = { provider: 'third', providerAccountId: 'new' }
    assert.equal(await adapter.commitSignIn(link(user, third, verified)), 'conflict')
    assert.equal(await adapter.getUserByAccount(third.provider, third.providerAccountId), null)
    assert.equal((await adapter.getUser(user.id))?.emailVerified, false)
  },

  async 'lets one of two parallel unlinks remove an account'(adapter, other) {
    const user = await createUserWithAccount(adapter, {}, identity)
    await linkAccount(adapter, { ...backup, userId: user.id })
    await linkAccount(adapter, { provider: 'steam', providerAccountId: 'link-only', userId: user.id })
    const results = await Promise.all([
      adapter.unlinkAccount({ ...identity, userId: user.id, loginProviders }),
      other.unlinkAccount({ ...backup, userId: user.id, loginProviders }),
    ])
    assert.deepEqual(results.sort(), ['last_login', 'unlinked'])
    const [last] = (await adapter.getAccounts(user.id)).filter((acc) => acc.provider !== 'steam')
    assert.ok(last)
    const twice = await Promise.all([adapter, other].map((client) => client.unlinkAccount({ ...last, loginProviders })))
    assert.deepEqual(twice, ['last_login', 'last_login'])
    assert.equal((await adapter.getAccounts(user.id)).length, 2)
  },

  async 'keeps the verification while an email login proves the address'(adapter) {
    const user = await createUserWithAccount(adapter, { email, emailVerified: true }, login)
    await linkAccount(adapter, { ...identity, userId: user.id })
    await linkAccount(adapter, { ...backup, userId: user.id })
    assert.equal(await adapter.unlinkAccount({ ...identity, userId: user.id, loginProviders }), 'unlinked')
    assert.equal((await adapter.getUser(user.id))?.emailVerified, true)
    assert.equal(await adapter.unlinkAccount({ ...identity, userId: user.id, loginProviders }), 'not_found')
    await adapter.updateUser({ id: user.id, email: 'changed@example.com', emailVerified: true })
    await linkAccount(adapter, { ...identity, userId: user.id })
    assert.equal(await adapter.unlinkAccount({ ...identity, userId: user.id, loginProviders }), 'unlinked')
    assert.equal((await adapter.getUser(user.id))?.emailVerified, false)
    await adapter.updateUser({ id: user.id, email, emailVerified: true })
    assert.equal(await adapter.unlinkAccount({ ...login, userId: user.id, loginProviders }), 'unlinked')
    assert.equal((await adapter.getUser(user.id))?.emailVerified, false)
  },

  async 'links an account once and one account per provider'(adapter, other) {
    const first = await adapter.createUser({})
    const second = await other.createUser({})
    oneWinner(
      await Promise.all([
        adapter.commitSignIn(link(first, identity, promoted)),
        other.commitSignIn(
          link(second, identity, {
            update: { email: 'second@example.com', emailVerified: true },
            claimEmail: 'second@example.com',
          }),
        ),
      ]),
    )
    const winner = await adapter.getUserByAccount(identity.provider, identity.providerAccountId)
    assert.ok(winner?.emailVerified)
    const loser = winner.id === first.id ? second : first
    assert.deepEqual(await adapter.getUserAndAccounts(loser.id), { user: loser, accounts: [] })
    oneWinner(
      await Promise.all([
        adapter.commitSignIn(link(loser, backup)),
        other.commitSignIn(link(loser, { ...backup, providerAccountId: 'different' })),
      ]),
    )
    assert.equal((await adapter.getAccounts(loser.id)).length, 1)
  },

  async 'gives an email to one of two users who claim it at once'(adapter, other) {
    const first = await adapter.createUser({})
    const second = await other.createUser({})
    oneWinner(
      await Promise.all([
        adapter.commitSignIn(link(first, identity, promoted)),
        other.commitSignIn(link(second, backup, promoted)),
      ]),
    )
    const winner = await adapter.getUserByEmail(email)
    assert.ok(winner?.emailVerified)
    const loser = winner.id === first.id ? second : first
    assert.deepEqual(await adapter.getUserAndAccounts(loser.id), { user: loser, accounts: [] })
  },

  async 'gives an email to one of two users who sign up with it at once'(adapter, other) {
    const user = { email, emailVerified: true }
    oneWinner(
      await Promise.all([
        adapter.createUserWithAccount({
          user: { ...user, id: crypto.randomUUID() },
          account: identity,
          claimEmail: email,
        }),
        other.createUserWithAccount({ user: { ...user, id: crypto.randomUUID() }, account: backup, claimEmail: email }),
      ]),
    )
    const owner = await adapter.getUserByEmail(email)
    assert.equal((await adapter.getAccounts(owner!.id)).length, 1)
  },

  async 'lets one of an email login and a primary email claim an address'(adapter, other) {
    const first = await adapter.createUser({ email: 'first@example.com' })
    const second = await other.createUser({})
    oneWinner(
      await Promise.all([
        adapter.commitSignIn(link(first, login, { claimEmail: email })),
        other.commitSignIn(link(second, backup, promoted)),
      ]),
    )
    assert.notEqual(!!(await adapter.getUserByAccount('email', email)), !!(await adapter.getUserByEmail(email)))
  },

  async 'lets one of an email login and a sign-up claim an address'(adapter, other) {
    const user = await adapter.createUser({ email: 'primary@example.com' })
    const id = crypto.randomUUID()
    oneWinner(
      await Promise.all([
        adapter.commitSignIn(link(user, login, { claimEmail: email })),
        other.createUserWithAccount({ user: { id, email, emailVerified: true }, account: identity, claimEmail: email }),
      ]),
    )
    const created = await adapter.getUser(id)
    assert.deepEqual(await adapter.getUserByEmail(email), created)
    assert.deepEqual(await adapter.getUserByAccount(identity.provider, identity.providerAccountId), created)
    assert.equal((await adapter.getUserByAccount('email', email))?.id, created ? undefined : user.id)
  },

  async 'leaves no user behind when a sign-up claims a taken email or account'(adapter, other) {
    const owner = await createUserWithAccount(adapter, { email: 'primary@example.com', emailVerified: true }, backup)
    const linked = saved(await adapter.commitSignIn(link(owner, login, { claimEmail: email })))
    const id = crypto.randomUUID()
    const user = { id, email, emailVerified: true }
    assert.equal(await other.createUserWithAccount({ user, account: identity, claimEmail: email }), 'conflict')
    assert.equal(await other.createUserWithAccount({ user, account: login, claimEmail: email }), 'conflict')
    assert.equal(
      await other.createUserWithAccount({
        user: { id, email: 'PRIMARY@example.com' },
        account: identity,
        claimEmail: null,
      }),
      'conflict',
    )
    assert.equal(await other.createUserWithAccount({ user: { id }, account: backup, claimEmail: null }), 'conflict')
    assert.equal(
      await other.createUserWithAccount({ user: { id: owner.id }, account: identity, claimEmail: null }),
      'conflict',
    )
    assert.equal(await adapter.getUser(id), null)
    assert.deepEqual(await adapter.getAccounts(id), [])
    assert.equal(await adapter.getUserByAccount(identity.provider, identity.providerAccountId), null)
    assert.equal(await adapter.getUserByEmail(email), null)
    assert.deepEqual(await adapter.getUserByAccount('email', email), linked)
  },

  async 'keeps custom columns'(adapter) {
    const data = { email: ' Owner@Example.COM ', nickname: 'Custom' }
    const user = await createUserWithAccount(adapter, data, identity)
    assert.equal(user.email, email)
    assert.ok('nickname' in user && user.nickname === data.nickname)
  },

  async 'deletes a user and their accounts'(adapter, other) {
    const user = await createUserWithAccount(adapter, { email }, identity)
    await linkAccount(adapter, { ...backup, userId: user.id })
    await other.deleteUser(user.id)
    assert.equal(await adapter.getUser(user.id), null)
    assert.deepEqual(await adapter.getAccounts(user.id), [])
    await createUserWithAccount(adapter, { email }, identity)
  },

  async 'compares the owner, the identity and each original token field before a rotation'(adapter, other) {
    const user = await createUserWithAccount(adapter, {}, identity)
    const original = await account(adapter, user.id)
    const next = { ...original, accessToken: 'next', refreshToken: null, expiresAt: null }
    for (const diff of [
      { userId: crypto.randomUUID() },
      { provider: 'other' },
      { providerAccountId: 'other' },
      { accessToken: 'different' },
      { refreshToken: null },
      { expiresAt: null },
    ])
      assert.equal(await adapter.rotateAccount({ ...original, ...diff }, next), false)
    assert.deepEqual(await account(adapter, user.id), original)
    const results = await Promise.all([
      adapter.rotateAccount(original, next),
      other.rotateAccount(original, { ...next, accessToken: 'other' }),
    ])
    assert.equal(results.filter(Boolean).length, 1)
    const winner = await account(adapter, user.id)
    assert.equal(winner.accessToken, results[0] ? next.accessToken : 'other')
    assert.equal(winner.refreshToken, null)
    assert.equal(winner.expiresAt, null)
    assert.equal(
      await adapter.rotateAccount({ ...winner, refreshToken: undefined, expiresAt: undefined }, original),
      true,
    )
    assert.deepEqual(await account(adapter, user.id), original)
  },
}

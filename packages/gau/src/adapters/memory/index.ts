import type { Account, Adapter, NewUser, User } from '../../core/types'
import type { VerificationRecord } from '../../core/verification'
import { rotationFields, tokenChanges } from '../tokens'

const normalize = (email: string | null | undefined) => email?.trim().toLowerCase() ?? null
const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null)
const accountKey = ({ provider, providerAccountId }: Pick<Account, 'provider' | 'providerAccountId'>) =>
  JSON.stringify([provider, providerAccountId])

/** Keeps everything in memory, for tests and local development. Each method is atomic because it never awaits. */
export function MemoryAdapter(): Adapter {
  const verification = new Map<string, VerificationRecord>()
  const users = new Map<string, User>()
  const accounts = new Map<string, Account>()

  const accountsOf = (userId: string) => [...accounts.values()].filter((account) => account.userId === userId)
  const emailOwner = (email: string) => [...users.values()].find((user) => user.email === email)
  const readUser = (user: User | undefined) => (user ? { ...user } : null)

  function emailTaken(email: string | null, userId: string) {
    if (!email) return false
    const owners = [
      emailOwner(email)?.id,
      accounts.get(accountKey({ provider: 'email', providerAccountId: email }))?.userId,
    ]
    return owners.some((owner) => owner !== undefined && owner !== userId)
  }

  function newUser(data: NewUser): User {
    return {
      ...data,
      id: data.id ?? crypto.randomUUID(),
      name: data.name ?? null,
      email: normalize(data.email),
      image: data.image ?? null,
      emailVerified: data.emailVerified ?? null,
      role: data.role ?? undefined,
      sessionVersion: data.sessionVersion ?? 0,
    }
  }

  const userTaken = ({ id, email }: User) => users.has(id) || (!!email && !!emailOwner(email))

  return {
    verification: {
      async get(id) {
        const record = verification.get(id)
        return record ? { ...record } : null
      },
      async set(record, expectedVersion) {
        if ((verification.get(record.id)?.version ?? null) !== expectedVersion) return false
        verification.set(record.id, { ...record })
        return true
      },
      async deleteExpired(now) {
        for (const [id, record] of verification) {
          if (record.expiresAt <= now) verification.delete(id)
        }
      },
    },

    async getUser(id) {
      return readUser(users.get(id))
    },

    async getUserByEmail(email) {
      return readUser(emailOwner(email.trim().toLowerCase()))
    },

    async getUserByAccount(provider, providerAccountId) {
      const account = accounts.get(accountKey({ provider, providerAccountId }))
      return account ? readUser(users.get(account.userId)) : null
    },

    async getAccounts(userId) {
      return accountsOf(userId).map((account) => ({ ...account }))
    },

    async getUserAndAccounts(userId) {
      const user = readUser(users.get(userId))
      return user && { user, accounts: accountsOf(userId).map((account) => ({ ...account })) }
    },

    async createUserWithAccount({ user: data, account, claimEmail }) {
      const user = newUser(data)
      if (userTaken(user) || accounts.has(accountKey(account)) || emailTaken(claimEmail, user.id)) return 'conflict'
      users.set(user.id, user)
      accounts.set(accountKey(account), { type: 'oauth', ...account, userId: user.id })
      return { ...user }
    },

    async commitSignIn({ expected, account, isNewAccount, update, claimEmail }) {
      const user = users.get(expected.id)
      if (
        !user ||
        (['email', 'emailVerified', 'role', 'sessionVersion'] as const).some(
          (field) => !same(user[field], expected[field]),
        )
      )
        return 'conflict'
      const key = accountKey(account)
      const current = accounts.get(key)
      const accountFree = isNewAccount
        ? !current && !accountsOf(user.id).some((other) => other.provider === account.provider)
        : current?.userId === user.id
      if (!accountFree || emailTaken(claimEmail, user.id) || emailTaken(update.email ?? null, user.id))
        return 'conflict'
      const updated = { ...user, ...update }
      users.set(user.id, updated)
      accounts.set(
        key,
        current ? { ...current, ...tokenChanges(account) } : { type: 'oauth', ...account, userId: user.id },
      )
      return { ...updated }
    },

    async unlinkAccount({ userId, provider, providerAccountId, loginProviders }) {
      const key = accountKey({ provider, providerAccountId })
      if (accounts.get(key)?.userId !== userId) return 'not_found'
      const remaining = accountsOf(userId).filter((account) => accountKey(account) !== key)
      if (!remaining.length) return 'last_account'
      if (loginProviders.includes(provider) && !remaining.some((account) => loginProviders.includes(account.provider)))
        return 'last_login'
      accounts.delete(key)
      const user = users.get(userId)
      if (
        user?.emailVerified &&
        !remaining.some((account) => account.provider === 'email' && account.providerAccountId === user.email)
      )
        users.set(userId, { ...user, emailVerified: false })
      return 'unlinked'
    },

    async rotateAccount(expected, next) {
      const key = accountKey(expected)
      const current = accounts.get(key)
      if (current?.userId !== expected.userId || rotationFields.some((field) => !same(current[field], expected[field])))
        return false
      accounts.set(key, { ...current, ...tokenChanges(next) })
      return true
    },

    async incrementSessionVersion(id) {
      const user = users.get(id)
      if (!user) return false
      users.set(id, { ...user, sessionVersion: user.sessionVersion + 1 })
      return true
    },

    async createUser(data) {
      const user = newUser(data)
      if (userTaken(user) || emailTaken(user.email ?? null, user.id))
        throw new Error('A user with this ID or email already exists.')
      users.set(user.id, user)
      return { ...user }
    },

    async updateUser(data) {
      const user = users.get(data.id)
      if (!user) throw new Error('User not found')
      const { sessionVersion: _version, ...changes }: Partial<User> = data
      const updated = { ...user, ...changes }
      if (data.email !== undefined) {
        updated.email = normalize(data.email)
        if (emailTaken(updated.email, user.id)) throw new Error('Email already exists')
        if (updated.email !== user.email && data.emailVerified === undefined) updated.emailVerified = false
      }
      users.set(user.id, updated)
      return { ...updated }
    },

    async deleteUser(id) {
      users.delete(id)
      for (const account of accountsOf(id)) accounts.delete(accountKey(account))
    },
  }
}

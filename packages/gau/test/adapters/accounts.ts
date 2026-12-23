import type { Account, AccountWrite, Adapter, NewUser, User } from '../../src'

async function commit(adapter: Adapter, { userId, ...account }: Account, isNewAccount: boolean) {
  const expected = await adapter.getUser(userId)
  const user =
    expected && (await adapter.commitSignIn({ expected, account, isNewAccount, update: {}, claimEmail: null }))
  if (!user || user === 'conflict') throw new Error(`Could not write the ${account.provider} account of ${userId}.`)
  return user
}

export const linkAccount = (adapter: Adapter, account: Account) => commit(adapter, account, true)
export const updateAccount = (adapter: Adapter, account: Account) => commit(adapter, account, false)

export async function createUserWithAccount(adapter: Adapter, data: NewUser, account: AccountWrite): Promise<User> {
  const claimEmail = data.emailVerified ? (data.email?.trim().toLowerCase() ?? null) : null
  const user = await adapter.createUserWithAccount({ user: { id: crypto.randomUUID(), ...data }, account, claimEmail })
  if (user === 'conflict') throw new Error(`Could not create a user with a ${account.provider} account.`)
  return user
}

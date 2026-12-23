import type { Adapter } from '../../../src'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '@libsql/client'
import Database from 'better-sqlite3'
import { getTableName, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { drizzle as drizzleLibsql } from 'drizzle-orm/libsql'
import { integer, snakeCase, text } from 'drizzle-orm/sqlite-core'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test'
import { DrizzleAdapter } from '../../../src/adapters/drizzle'
import { createAuth } from '../../../src/core/createAuth'
import { applySignIn } from '../../../src/core/handlers/signIn'
import { GitHub, Google } from '../../../src/oauth'
import { sessionRevocationTests } from '../sessionRevocation'
import { verificationTests } from '../verification'
import { unlinkTests } from '../unlink'
import { signInTests } from '../signIn'
import { schemaSql } from './schemaSql'
import {
  accounts as accountsTable,
  users as usersTable,
  verification as verificationTable,
} from './sqlite.schema.fixture'
import { createUserWithAccount, linkAccount, updateAccount } from '../accounts'

const tables = { users: usersTable, accounts: accountsTable, verification: verificationTable }
const rolelessUsers = snakeCase.table(getTableName(usersTable), {
  id: text().primaryKey(),
  name: text(),
  email: text(),
  image: text(),
  emailVerified: integer({ mode: 'boolean' }),
  sessionVersion: integer().notNull().default(0),
  createdAt: integer({ mode: 'timestamp' }).notNull(),
  updatedAt: integer({ mode: 'timestamp' }).notNull(),
})

let ddl: string[]
beforeAll(async () => {
  ddl = await schemaSql('sqlite', new URL('./sqlite.schema.fixture.ts', import.meta.url))
})

function sqliteSchemaTests(
  getAdapter: () => Adapter,
  getDb: () => ReturnType<typeof drizzle> | ReturnType<typeof drizzleLibsql>,
) {
  signInTests(getAdapter, () => DrizzleAdapter(getDb(), tables))

  it('rolls back user creation when the first account insert fails', async () => {
    const adapter = getAdapter()
    const identity = { provider: 'github', providerAccountId: 'already-owned' }
    const owner = await createUserWithAccount(adapter, { email: 'owner@example.com' }, identity)
    await expect(
      createUserWithAccount(adapter, { id: 'orphan', email: 'orphan@example.com' }, identity),
    ).rejects.toThrow()
    expect(await adapter.getUser('orphan')).toBeNull()
    expect(await adapter.getUserByEmail('orphan@example.com')).toBeNull()
    expect(await adapter.getUserByAccount(identity.provider, identity.providerAccountId)).toMatchObject({
      id: owner.id,
    })
  })

  it('enforces normalized email uniqueness and defaults the session version in the database', async () => {
    const adapter = getAdapter()
    const row = await getDb()
      .insert(usersTable)
      .values({
        id: 'owner',
        email: ' Owner@Example.COM ',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning()
      .get()
    expect(row).toMatchObject({ sessionVersion: 0, nickname: 'New user' })
    expect(await adapter.getUserByEmail('owner@example.com')).toMatchObject({ id: 'owner' })
    await expect(adapter.createUser({ email: 'owner@example.com' })).rejects.toThrow()
    const extra = { id: 'owner', role: 'admin', nickname: 'Custom' }
    expect(await adapter.updateUser(extra)).toMatchObject(extra)
  })
}

describe('sqlite drizzle adapter with better-sqlite3', () => {
  let db: ReturnType<typeof drizzle>
  let adapter: Adapter
  let client: Database.Database
  verificationTests(() => adapter.verification)
  sqliteSchemaTests(
    () => adapter,
    () => db,
  )
  sessionRevocationTests(() => adapter)
  unlinkTests(
    () => adapter,
    () => DrizzleAdapter(db, tables),
  )

  beforeEach(() => {
    client = new Database(':memory:')
    db = drizzle({ client })
    // gau removes a user's accounts itself, so it can't depend on this.
    client.pragma('foreign_keys = OFF')
    client.exec(ddl.join('\n'))
    adapter = DrizzleAdapter(db, tables)
  })

  afterEach(() => {
    client.close()
  })

  it('signs in with the matching account when a user has two accounts of a provider', async () => {
    client.exec('DROP INDEX test_accounts_user_id_provider_idx')
    const user = await adapter.createUser({})
    await db
      .insert(accountsTable)
      .values(
        ['first', 'second'].map((id) => ({
          userId: user.id,
          provider: 'github',
          providerAccountId: id,
          accessToken: id,
        })),
      )
    const auth = createAuth({ adapter, providers: [], jwt: { secret: 'test-auth-secret-at-least-32-bytes' } })
    const tokens = { accessToken: 'new' }
    const result = await applySignIn(auth, {
      method: 'oauth',
      request: new Request('https://app.test/callback'),
      providerId: 'github',
      tokens,
      accountTokens: tokens,
      providerUser: { id: 'second', email: null, emailVerified: false, name: 'Owner', avatar: null, raw: {} },
    })
    expect(result).toMatchObject({ created: false, user: { id: user.id } })
    const stored = await adapter.getAccounts(user.id)
    expect(Object.fromEntries(stored.map((account) => [account.providerAccountId, account.accessToken]))).toEqual({
      first: 'first',
      second: 'new',
    })
  })

  it('serializes unlink through independent connections to one SQLite file', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'gau-unlink-'))
    const filename = join(directory, 'auth.sqlite')
    const firstClient = new Database(filename)
    const secondClient = new Database(filename)
    try {
      firstClient.exec(ddl.join('\n'))
      const firstAdapter = DrizzleAdapter(drizzle({ client: firstClient }), tables)
      const secondAdapter = DrizzleAdapter(drizzle({ client: secondClient }), tables)
      const providers = [
        GitHub({ clientId: 'id', clientSecret: 'secret' }),
        Google({ clientId: 'id', clientSecret: 'secret' }),
      ]
      const jwt = { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' } as const
      const first = createAuth({ adapter: firstAdapter, providers, jwt })
      const second = createAuth({ adapter: secondAdapter, providers, jwt })
      const user = await first.adapter.createUser({})
      await linkAccount(first.adapter, { userId: user.id, provider: 'github', providerAccountId: 'gh' })
      await linkAccount(first.adapter, { userId: user.id, provider: 'google', providerAccountId: 'gg' })
      const results = await Promise.allSettled([
        first.unlinkAccount(user.id, 'github'),
        second.unlinkAccount(user.id, 'google'),
      ])
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter((result) => result.status === 'rejected')).toEqual([
        expect.objectContaining({ reason: expect.objectContaining({ code: 'CANNOT_UNLINK_LAST_ACCOUNT' }) }),
      ])
      expect(await first.adapter.getAccounts(user.id)).toHaveLength(1)
    } finally {
      firstClient.close()
      secondClient.close()
      unlinkSync(filename)
      rmdirSync(directory)
    }
  })

  it('createUser: should create a new user with all fields', async () => {
    const user = await adapter.createUser({
      name: 'Test User',
      email: 'test@example.com',
      image: 'image.png',
      emailVerified: true,
    })
    expect(user.id).toBeDefined()
    expect(user.name).toBe('Test User')
    expect(user.email).toBe('test@example.com')
    expect(user.image).toBe('image.png')
    expect(user.emailVerified).toBe(true)
    expect((user as any).createdAt).toBeInstanceOf(Date)
    expect((user as any).updatedAt).toBeInstanceOf(Date)
  })

  it('createUser: should create a user with only an email', async () => {
    const user = await adapter.createUser({ email: 'minimal@example.com' })
    expect(user.id).toBeDefined()
    expect(user.email).toBe('minimal@example.com')
    expect(user.name).toBeNull()
    expect(user.image).toBeNull()
    expect(user.emailVerified).toBeNull()
  })

  it('getUser: should retrieve a user by id', async () => {
    const createdUser = await adapter.createUser({ email: 'get@example.com' })
    const user = await adapter.getUser(createdUser.id)
    expect(user).toEqual(createdUser)
  })

  it('getUser: should return null for a non-existent user', async () => {
    const user = await adapter.getUser('non-existent-id')
    expect(user).toBeNull()
  })

  it('getUserByEmail: should retrieve a user by email', async () => {
    const createdUser = await adapter.createUser({ email: 'getbyemail@example.com' })
    const user = await adapter.getUserByEmail('getbyemail@example.com')
    expect(user).toEqual(createdUser)
  })

  it('getUserByEmail: should return null for a non-existent email', async () => {
    const user = await adapter.getUserByEmail('non-existent@example.com')
    expect(user).toBeNull()
  })

  it('getUserByAccount: should retrieve a user by account', async () => {
    const createdUser = await adapter.createUser({ email: 'getbyaccount@example.com' })
    await linkAccount(adapter, {
      userId: createdUser.id,
      provider: 'test-provider',
      providerAccountId: 'test-provider-id',
    })
    const user = await adapter.getUserByAccount('test-provider', 'test-provider-id')
    expect(user).toMatchObject({ id: createdUser.id, email: createdUser.email })
  })

  it('getUserByAccount: should return null for a non-existent account', async () => {
    const user = await adapter.getUserByAccount('non-existent-provider', 'non-existent-id')
    expect(user).toBeNull()
  })

  it('updateUser: should update user fields', async () => {
    const createdUser = await adapter.createUser({ name: 'Original Name', email: 'update@example.com' })
    const updatedUser = await adapter.updateUser({
      id: createdUser.id,
      name: 'Updated Name',
      image: 'new-image.png',
      emailVerified: true,
    })
    expect(updatedUser.name).toBe('Updated Name')
    expect(updatedUser.image).toBe('new-image.png')
    expect(updatedUser.emailVerified).toBe(true)
    expect(updatedUser.email).toBe('update@example.com')
  })

  it('updateUser: should reject a missing user', async () => {
    await expect(
      adapter.updateUser({
        id: 'missing-user',
        name: 'Missing',
      }),
    ).rejects.toThrow('User not found')
  })

  it('ignores roles when the user table has no role column', async () => {
    db.run(sql`ALTER TABLE test_users DROP COLUMN role`)
    const legacy = DrizzleAdapter(db, { ...tables, users: rolelessUsers })
    const created = await legacy.createUser({ email: 'roleless@example.com', role: 'admin' })
    expect(created).not.toHaveProperty('role')
    const updated = await legacy.updateUser({ id: created.id, name: 'Updated', role: 'user' })
    expect(updated.name).toBe('Updated')
    expect(updated).not.toHaveProperty('role')
  })

  it('linkAccount: should link an account to a user', async () => {
    const user = await adapter.createUser({ email: 'link@example.com' })
    await linkAccount(adapter, {
      userId: user.id,
      provider: 'test-provider',
      providerAccountId: 'test-provider-id',
    })
    const retrievedUser = await adapter.getUserByAccount('test-provider', 'test-provider-id')
    expect(retrievedUser).toMatchObject({ id: user.id, email: user.email })
  })

  it('updateAccount: should update token fields for an account', async () => {
    const user = await adapter.createUser({ email: 'tokens@example.com' })
    await linkAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'gh1' })

    await updateAccount(adapter, {
      userId: user.id,
      provider: 'github',
      providerAccountId: 'gh1',
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      expiresAt: 123456,
      idToken: 'id-token',
      tokenType: 'Bearer',
      scope: 'read',
    })

    const accounts = await adapter.getAccounts(user.id)
    const acc = accounts.find((a) => a.provider === 'github' && a.providerAccountId === 'gh1')!
    expect(acc.accessToken).toBe('new-access')
    expect(acc.refreshToken).toBe('new-refresh')
    expect(acc.expiresAt).toBe(123456)
    expect(acc.idToken).toBe('id-token')
    expect(acc.tokenType).toBe('Bearer')
    expect(acc.scope).toBe('read')
  })

  it('deleteUser: should delete a user', async () => {
    const user = await adapter.createUser({ email: 'delete@example.com' })
    expect(await adapter.getUser(user.id)).not.toBeNull()
    await adapter.deleteUser(user.id)
    expect(await adapter.getUser(user.id)).toBeNull()
  })

  it('getAccounts: should return all accounts for a user', async () => {
    const user = await adapter.createUser({ email: 'accounts@example.com' })
    await linkAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'gh1' })
    await linkAccount(adapter, { userId: user.id, provider: 'google', providerAccountId: 'gg1' })
    const accounts = await adapter.getAccounts(user.id)
    expect(accounts).toHaveLength(2)
    expect(accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: 'github', providerAccountId: 'gh1' }),
        expect.objectContaining({ provider: 'google', providerAccountId: 'gg1' }),
      ]),
    )
  })

  it('getAccounts: should return an empty array for a user with no accounts', async () => {
    const user = await adapter.createUser({ email: 'no-accounts@example.com' })
    const accounts = await adapter.getAccounts(user.id)
    expect(accounts).toEqual([])
  })

  it('getAccounts: should return an empty array for a non-existent user', async () => {
    const accounts = await adapter.getAccounts('non-existent-user-id')
    expect(accounts).toEqual([])
  })

  it('getUserAndAccounts: should return user and their accounts', async () => {
    const user = await adapter.createUser({ email: 'userandaccounts@example.com' })
    await linkAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'gh1' })
    await linkAccount(adapter, { userId: user.id, provider: 'google', providerAccountId: 'gg1' })

    const result = await adapter.getUserAndAccounts(user.id)
    expect(result).not.toBeNull()
    expect(result!.user).toMatchObject({ id: user.id, email: user.email })
    expect(result!.accounts).toHaveLength(2)
    expect(result!.accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: 'github', providerAccountId: 'gh1' }),
        expect.objectContaining({ provider: 'google', providerAccountId: 'gg1' }),
      ]),
    )
  })

  it('getUserAndAccounts: should return user and empty array for user with no accounts', async () => {
    const user = await adapter.createUser({ email: 'userandnoaccounts@example.com' })
    const result = await adapter.getUserAndAccounts(user.id)
    expect(result).not.toBeNull()
    expect(result!.user).toEqual(user)
    expect(result!.accounts).toEqual([])
  })

  it('getUserAndAccounts: should return null for non-existent user', async () => {
    const result = await adapter.getUserAndAccounts('non-existent-user-id')
    expect(result).toBeNull()
  })

  it('unlinkAccount: should unlink an account from a user', async () => {
    const user = await adapter.createUser({ email: 'unlink@example.com' })
    await linkAccount(adapter, {
      userId: user.id,
      provider: 'github',
      providerAccountId: 'gh1',
    })
    let accounts = await adapter.getAccounts(user.id)
    expect(accounts).toHaveLength(1)

    await linkAccount(adapter, { userId: user.id, provider: 'google', providerAccountId: 'gg1' })
    expect(
      await adapter.unlinkAccount({
        userId: user.id,
        provider: 'github',
        providerAccountId: 'gh1',
        loginProviders: ['github', 'google'],
      }),
    ).toBe('unlinked')

    accounts = await adapter.getAccounts(user.id)
    expect(accounts.map((account) => account.provider)).toEqual(['google'])

    const userByAccount = await adapter.getUserByAccount('github', 'gh1')
    expect(userByAccount).toBeNull()
  })

  it('unlinkAccount: should not affect other accounts for the same user', async () => {
    const user = await adapter.createUser({ email: 'unlink-multi@example.com' })
    await linkAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'gh1' })
    await linkAccount(adapter, { userId: user.id, provider: 'google', providerAccountId: 'gg1' })

    await adapter.unlinkAccount({
      userId: user.id,
      provider: 'github',
      providerAccountId: 'gh1',
      loginProviders: ['github', 'google'],
    })

    const accounts = await adapter.getAccounts(user.id)
    expect(accounts).toHaveLength(1)
    expect(accounts[0]!.provider).toBe('google')

    const userByGhAccount = await adapter.getUserByAccount('github', 'gh1')
    expect(userByGhAccount).toBeNull()
    const userByGgAccount = await adapter.getUserByAccount('google', 'gg1')
    expect(userByGgAccount).toMatchObject({ id: user.id, email: user.email })
  })

  it('unlinkAccount: unlinking a non-existent account should not throw', async () => {
    await expect(
      adapter.unlinkAccount({ userId: 'missing', provider: 'noop', providerAccountId: 'noop', loginProviders: [] }),
    ).resolves.toBe('not_found')
  })
})

describe('sqlite drizzle adapter with libsql', () => {
  let db: ReturnType<typeof drizzleLibsql>
  let adapter: Adapter
  let client: ReturnType<typeof createClient>
  verificationTests(() => adapter.verification)
  sqliteSchemaTests(
    () => adapter,
    () => db,
  )
  sessionRevocationTests(() => adapter)
  unlinkTests(
    () => adapter,
    () => DrizzleAdapter(db, tables),
  )

  beforeEach(async () => {
    client = createClient({ url: ':memory:' })
    db = drizzleLibsql({ client })
    await client.execute('PRAGMA foreign_keys = ON')
    await client.executeMultiple(ddl.join('\n'))
    adapter = DrizzleAdapter(db, tables)
  })

  afterEach(() => {
    client.close()
  })

  it('should create and retrieve a user', async () => {
    const user = await adapter.createUser({
      name: 'LibSQL User',
      email: 'libsql@example.com',
    })
    expect(user).toBeDefined()
    expect((user as any).createdAt).toBeInstanceOf(Date)
    expect((user as any).updatedAt).toBeInstanceOf(Date)
    const fetchedUser = await adapter.getUser(user.id)
    expect(fetchedUser).toEqual(user)
  })

  it('getAccounts: should return accounts for a user with libsql', async () => {
    const user = await adapter.createUser({ email: 'libsql-accounts@example.com' })
    await linkAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'gh1' })
    const accounts = await adapter.getAccounts(user.id)
    expect(accounts).toHaveLength(1)
    expect(accounts[0]?.provider).toBe('github')
  })

  it('getUserAndAccounts: should return user and accounts with libsql', async () => {
    const user = await adapter.createUser({ email: 'libsql-userandaccounts@example.com' })
    await linkAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'gh1' })
    const result = await adapter.getUserAndAccounts(user.id)
    expect(result).not.toBeNull()
    expect(result!.user).toEqual(user)
    expect(result!.accounts).toHaveLength(1)
    expect(result!.accounts[0]?.provider).toBe('github')
  })

  it('updateAccount: should update token fields for an account with libsql', async () => {
    const user = await adapter.createUser({ email: 'libsql-tokens@example.com' })
    await linkAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'gh1' })

    await updateAccount(adapter, {
      userId: user.id,
      provider: 'github',
      providerAccountId: 'gh1',
      accessToken: 'libsql-access',
      refreshToken: 'libsql-refresh',
      expiresAt: 654321,
      idToken: 'libsql-id',
      tokenType: 'Bearer',
      scope: 'email',
    })

    const accounts = await adapter.getAccounts(user.id)
    const acc = accounts.find((a) => a.provider === 'github' && a.providerAccountId === 'gh1')!
    expect(acc.accessToken).toBe('libsql-access')
    expect(acc.refreshToken).toBe('libsql-refresh')
    expect(acc.expiresAt).toBe(654321)
    expect(acc.idToken).toBe('libsql-id')
    expect(acc.tokenType).toBe('Bearer')
    expect(acc.scope).toBe('email')
  })

  it('unlinkAccount: should unlink an account with libsql', async () => {
    const user = await adapter.createUser({ email: 'libsql-unlink@example.com' })
    await linkAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'gh1' })

    let accounts = await adapter.getAccounts(user.id)
    expect(accounts).toHaveLength(1)

    await linkAccount(adapter, { userId: user.id, provider: 'google', providerAccountId: 'gg1' })
    await adapter.unlinkAccount({
      userId: user.id,
      provider: 'github',
      providerAccountId: 'gh1',
      loginProviders: ['github', 'google'],
    })

    accounts = await adapter.getAccounts(user.id)
    expect(accounts.map((account) => account.provider)).toEqual(['google'])
  })

  it('updateUser: should reject a missing user', async () => {
    await expect(
      adapter.updateUser({
        id: 'missing-user',
        name: 'Missing',
      }),
    ).rejects.toThrow('User not found')
  })
})

import type { PostgresDatabase } from '../../../src/adapters/drizzle/pg'
import type { Adapter } from '../../../src'
import { PGlite } from '@electric-sql/pglite'
import { NeonHttpSession } from 'drizzle-orm/neon-http/session'
import { PgAsyncDatabase, PgDialect } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pglite'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { DrizzleAdapter } from '../../../src/adapters/drizzle'
import { postgresDialect } from '../../../src/adapters/drizzle/pg'
import { sessionRevocationTests } from '../sessionRevocation'
import { verificationTests } from '../verification'
import { unlinkTests } from '../unlink'
import { signInTests } from '../signIn'
import { accounts as accountsTable, users as usersTable, verification as verificationTable } from './pg.schema.fixture'
import { schemaSql } from './schemaSql'
import { createUserWithAccount, linkAccount, updateAccount } from '../accounts'

// Vitest uses the project's hookTimeout instead of the CLI flag for these hooks.
const pgliteHookTimeout = 90_000

const tables = { users: usersTable, accounts: accountsTable, verification: verificationTable }

describe('postgres drizzle adapter', () => {
  let db: ReturnType<typeof drizzle>
  let adapter: Adapter
  let client: PGlite
  let ddl: string
  verificationTests(() => adapter.verification)
  sessionRevocationTests(() => adapter)
  // PGlite queues transactions on one connection; this exercises the real PG
  // transaction path but does not emulate independent backend lock contention.
  unlinkTests(
    () => adapter,
    () => DrizzleAdapter(db, tables),
  )
  signInTests(
    () => adapter,
    () => DrizzleAdapter(db, tables),
  )

  beforeAll(async () => {
    ddl = (await schemaSql('postgresql', new URL('./pg.schema.fixture.ts', import.meta.url))).join('\n')
  })

  beforeEach(async () => {
    client = new PGlite()
    db = drizzle({ client })
    await client.exec(ddl)
    adapter = DrizzleAdapter(db, tables)
  }, pgliteHookTimeout)

  afterEach(async () => {
    await client.close()
  }, pgliteHookTimeout)

  it('rolls back user creation when the first account insert fails', async () => {
    const identity = { provider: 'github', providerAccountId: 'already-owned' }
    const owner = await createUserWithAccount(adapter, { email: 'owner@example.com' }, identity)
    const id = crypto.randomUUID()
    await expect(createUserWithAccount(adapter, { id, email: 'orphan@example.com' }, identity)).rejects.toThrow()
    expect(await adapter.getUser(id)).toBeNull()
    expect(await adapter.getUserByEmail('orphan@example.com')).toBeNull()
    expect(await adapter.getUserByAccount(identity.provider, identity.providerAccountId)).toMatchObject({
      id: owner.id,
    })
  })

  it('locks the user before the unlink in a read-committed transaction', async () => {
    const user = await adapter.createUser({})
    await linkAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'gh' })
    await linkAccount(adapter, { userId: user.id, provider: 'google', providerAccountId: 'gg' })
    const queries: string[] = []
    const logged = DrizzleAdapter(
      drizzle({
        client,
        logger: {
          logQuery(query) {
            queries.push(query)
          },
        },
      }),
      tables,
    )
    expect(
      await logged.unlinkAccount({
        userId: user.id,
        provider: 'github',
        providerAccountId: 'gh',
        loginProviders: ['github', 'google'],
      }),
    ).toBe('unlinked')
    const isolation = queries.findIndex((query) => query.includes('isolation level read committed'))
    const lock = queries.findIndex((query) => query.includes('test_users') && query.includes('for update'))
    const deletion = queries.findIndex((query) => query.startsWith('delete'))
    expect(isolation).toBeGreaterThanOrEqual(0)
    expect(lock).toBeGreaterThan(isolation)
    expect(deletion).toBeGreaterThan(lock)
    expect(queries[deletion]).toContain('"test_accounts"."user_id"')
    expect(queries[deletion]).toContain('returning')
  })

  it.each([
    ['most clients', (state: string) => ({ code: state })],
    ['Bun', (state: string) => ({ code: 'ERR_POSTGRES_SERVER_ERROR', errno: state })],
  ])('recognizes constraint errors from %s', (_client, fields) => {
    const dialect = postgresDialect(db, tables)
    const failed = (state: string) =>
      new Error('Failed query', { cause: Object.assign(new Error('constraint'), fields(state), { column: 'user_id' }) })
    expect(dialect.isUniqueViolation(failed('23505'))).toBe(true)
    expect(dialect.isUniqueViolation(failed('23502'))).toBe(false)
    expect(dialect.isNullViolation(failed('23502'), 'test_accounts', 'user_id')).toBe(true)
    expect(dialect.isNullViolation(failed('23502'), 'test_accounts', 'provider')).toBe(false)
  })

  describe('Neon HTTP batching', () => {
    let httpDb: PostgresDatabase
    let query: ReturnType<typeof vi.fn>
    let transaction: ReturnType<typeof vi.fn>

    beforeEach(async () => {
      // Use the real HTTP session with lazy Neon-style query promises, backed by PGlite.
      // PGlite serializes transactions; this checks SQL/protocol, not backend lock contention.
      await client.exec("set default_transaction_isolation = 'repeatable read'")
      const makeQuery = (sql: string, params: unknown[], options: { arrayMode?: boolean }) => ({
        sql,
        params,
        options,
        then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
          return client.query(sql, params, { rowMode: options.arrayMode ? 'array' : 'object' }).then(resolve, reject)
        },
      })
      query = vi.fn(makeQuery)
      transaction = vi.fn(async (queries: ReturnType<typeof makeQuery>[], options: Record<string, unknown>) => {
        expect(options).toMatchObject({ authToken: 'http-auth', fullResults: true, arrayMode: true })
        return client.transaction(async (tx) => {
          const results = []
          for (const query of queries)
            results.push(
              await tx.query(query.sql, query.params, { rowMode: query.options.arrayMode ? 'array' : 'object' }),
            )
          return results
        })
      })
      const dialect = new PgDialect()
      const session = new NeonHttpSession(
        { query, transaction } as unknown as ConstructorParameters<typeof NeonHttpSession>[0],
        dialect,
        {},
        { authToken: 'http-auth' },
      )
      vi.spyOn(session, 'transaction').mockRejectedValue(new Error('Interactive transactions are unsupported'))
      httpDb = new PgAsyncDatabase(dialect, session, {})
      adapter = DrizzleAdapter(httpDb, tables)
    }, pgliteHookTimeout)

    unlinkTests(
      () => adapter,
      () => DrizzleAdapter(httpDb, tables),
    )
    signInTests(
      () => adapter,
      () => DrizzleAdapter(httpDb, tables),
    )

    it('rolls back the user insert in the batch if account insertion fails', async () => {
      const identity = { provider: 'google', providerAccountId: 'existing' }
      const owner = await createUserWithAccount(adapter, { name: 'Owner' }, identity)
      const id = crypto.randomUUID()
      await expect(createUserWithAccount(adapter, { id }, identity)).rejects.toThrow()
      expect(await adapter.getUser(id)).toBeNull()
      expect(await adapter.getUserByAccount(identity.provider, identity.providerAccountId)).toMatchObject({
        id: owner.id,
      })
      expect(httpDb._.session.transaction).not.toHaveBeenCalled()
      expect(transaction).toHaveBeenCalledTimes(2)
    })

    it('locks the normalized email before either first sign-in insert gets its snapshot', async () => {
      await createUserWithAccount(
        adapter,
        { email: ' New@Example.com ', emailVerified: true },
        { provider: 'github', providerAccountId: 'new' },
      )
      expect(transaction).toHaveBeenCalledTimes(1)
      const statements = query.mock.calls.map((call) => call[0] as string)
      expect(statements[0]).toBe('set transaction isolation level read committed')
      expect(statements[1]).toContain('pg_advisory_xact_lock(hashtextextended(')
      expect(query.mock.calls[1]?.[1]).toEqual(['new@example.com'])
      expect(statements[2]).toContain('insert into "test_users"')
      expect(statements[3]).toContain('insert into "test_accounts"')
    })

    it('batches isolation, user lock, unlink and outcome read in separate statements', async () => {
      const user = await adapter.createUser({})
      await linkAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'gh' })
      await linkAccount(adapter, { userId: user.id, provider: 'google', providerAccountId: 'gg' })
      query.mockClear()
      transaction.mockClear()
      expect(
        await adapter.unlinkAccount({
          userId: user.id,
          provider: 'github',
          providerAccountId: 'gh',
          loginProviders: ['github', 'google'],
        }),
      ).toBe('unlinked')
      expect(httpDb._.session.transaction).not.toHaveBeenCalled()
      expect(transaction).toHaveBeenCalledTimes(1)
      const statements = query.mock.calls.map((call) => call[0] as string)
      expect(statements).toHaveLength(5)
      expect(statements[0]).toBe('set transaction isolation level read committed')
      expect(statements[1]).toContain('"test_users"')
      expect(statements[1]).toContain('for update')
      expect(statements[2]).toMatch(/^update "test_users"/)
      expect(statements[3]).toMatch(/^delete from "test_accounts"/)
      expect(statements[4]).toMatch(/^select /)
      expect(statements[4]).toContain('"test_accounts"')
    })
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
    const user = await adapter.getUser(crypto.randomUUID())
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

  it('updateUser: should reject a missing user', async () => {
    await expect(adapter.updateUser({ id: crypto.randomUUID(), name: 'Missing' })).rejects.toThrow('User not found')
  })

  it('preserves roles, extra fields, and Date timestamps through writes and joins', async () => {
    const data = { email: 'extended@example.com', role: 'admin', nickname: 'Custom' }
    const created = await adapter.createUser(data)
    expect(created).toMatchObject({ ...data, createdAt: expect.any(Date), updatedAt: expect.any(Date) })

    await linkAccount(adapter, { userId: created.id, provider: 'github', providerAccountId: 'extended' })
    const update = { id: created.id, role: 'user', nickname: 'Changed' }
    const updated = await adapter.updateUser(update)
    expect(updated).toMatchObject(update)
    expect(await adapter.getUserByAccount('github', 'extended')).toEqual(updated)
    expect((await adapter.getUserAndAccounts(created.id))?.user).toEqual(updated)
  })

  it('only updates tokens on the matching user and provider account', async () => {
    const user = await adapter.createUser({ email: 'scoped@example.com' })
    await linkAccount(adapter, {
      userId: user.id,
      provider: 'github',
      providerAccountId: 'one',
      accessToken: 'original',
      refreshToken: 'refresh',
    })
    await linkAccount(adapter, { userId: user.id, provider: 'google', providerAccountId: 'two', accessToken: 'other' })
    const other = await adapter.createUser({})
    await expect(
      updateAccount(adapter, {
        userId: other.id,
        provider: 'github',
        providerAccountId: 'one',
        accessToken: 'wrong-user',
      }),
    ).rejects.toThrow('Could not write')
    expect(
      (await adapter.getAccounts(user.id)).find((account) => account.providerAccountId === 'one')?.accessToken,
    ).toBe('original')

    await updateAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'one', accessToken: null })
    expect(await adapter.getAccounts(user.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ providerAccountId: 'one', accessToken: null, refreshToken: 'refresh' }),
        expect.objectContaining({ providerAccountId: 'two', accessToken: 'other' }),
      ]),
    )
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
    await linkAccount(adapter, { userId: user.id, provider: 'github', providerAccountId: 'cascade' })
    expect(await adapter.getUser(user.id)).not.toBeNull()
    await adapter.deleteUser(user.id)
    expect(await adapter.getUser(user.id)).toBeNull()
    expect(await adapter.getAccounts(user.id)).toEqual([])
  })

  it('enforces normalized email uniqueness and defaults the session version in the database', async () => {
    const timestamps = { createdAt: new Date(), updatedAt: new Date() }
    const [user] = await db
      .insert(usersTable)
      .values({
        id: crypto.randomUUID(),
        email: ' Owner@Example.COM ',
        ...timestamps,
      })
      .returning()
    expect(user).toMatchObject({ sessionVersion: 0, nickname: 'New user' })
    expect(await adapter.getUserByEmail('owner@example.com')).toMatchObject({ id: user.id })
    await expect(adapter.createUser({ email: 'owner@example.com' })).rejects.toThrow()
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
    const accounts = await adapter.getAccounts(crypto.randomUUID())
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
    const result = await adapter.getUserAndAccounts(crypto.randomUUID())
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
      adapter.unlinkAccount({
        userId: crypto.randomUUID(),
        provider: 'noop',
        providerAccountId: 'noop',
        loginProviders: [],
      }),
    ).resolves.toBe('not_found')
  })
})

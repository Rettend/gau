import type { AnyRelations, Column, SQL } from 'drizzle-orm'
import type { SQLiteAsyncDatabase } from 'drizzle-orm/sqlite-core'
import type { Account, Adapter, NewUser, User } from '../../core/types'
import type { PostgresTables, SQLiteTables } from './schema'
import { and, eq, getTableName, inArray, isNull, lte, ne, not, sql } from 'drizzle-orm'
import { rotationFields, tokenChanges } from '../tokens'

// The query builders gau uses are the same in both dialects, so the shared code is typed as async SQLite.
export type Database = SQLiteAsyncDatabase<'async', unknown, AnyRelations>
/** One statement of an atomic write. It must return rows, because better-sqlite3 can't read a statement without them. */
export type Step = (client: Database) => PromiseLike<any[]>

export interface Dialect {
  db: Database
  /**
   * Run the steps in order in one transaction and return the rows of each. Until it ends, no other call may change the
   * locked user's row or claim the same email.
   */
  atomic: (lock: { userId?: string; claimEmail?: string | null }, steps: Step[]) => Promise<any[]>
  isUniqueViolation: (error: unknown) => boolean
  isNullViolation: (error: unknown, table: string, column: string) => boolean
}

export function hasCause(
  error: unknown,
  match: (error: Error & { code?: unknown; errno?: unknown }) => boolean,
): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if (match(current)) return true
  }
  return false
}

const matches = (column: Column, value: unknown) => (value == null ? isNull(column) : eq(column, value))
const emailMatches = (column: Column, email: string) =>
  sql<boolean>`lower(trim(${column})) = ${email.trim().toLowerCase()}`
const found = (table: SQLiteTables[keyof SQLiteTables], where: SQL | undefined) =>
  sql`exists (select 1 from ${table} where ${where})`

export function drizzleAdapter(
  { db, atomic, isUniqueViolation, isNullViolation }: Dialect,
  tables: SQLiteTables | PostgresTables,
): Adapter {
  const { users, accounts, verification } = tables as SQLiteTables

  const byAccount = ({ provider, providerAccountId }: Pick<Account, 'provider' | 'providerAccountId'>) =>
    and(eq(accounts.provider, provider), eq(accounts.providerAccountId, providerAccountId))!
  const ownAccount = (userId: string, account: Pick<Account, 'provider' | 'providerAccountId'>) =>
    and(eq(accounts.userId, userId), byAccount(account))

  /** Whether no other user has the address as their email or as their `email` account. */
  const available = (userId: string, email: string) =>
    and(
      not(found(users, and(ne(users.id, userId), emailMatches(users.email, email)))),
      not(
        found(accounts, and(ne(accounts.userId, userId), byAccount({ provider: 'email', providerAccountId: email }))),
      ),
    )!

  /** The user's ID, or NULL if a check fails. Accounts need an owner, so writing NULL rolls back the whole transaction. */
  function ownerIf(userId: string, claimEmail: string | null, ...checks: (SQL | undefined)[]) {
    const free = claimEmail ? available(userId, claimEmail) : undefined
    return sql<string>`(select ${users.id} from ${users} where ${and(eq(users.id, userId), ...checks, free)})`
  }

  async function orConflict(write: Promise<User | undefined>): Promise<User | 'conflict'> {
    try {
      return (await write) ?? 'conflict'
    } catch (error) {
      if (isUniqueViolation(error) || isNullViolation(error, getTableName(accounts), accounts.userId.name))
        return 'conflict'
      throw error
    }
  }

  const newUser = (data: NewUser) => ({
    ...data,
    id: data.id ?? crypto.randomUUID(),
    name: data.name ?? null,
    email: data.email?.trim().toLowerCase() ?? null,
    image: data.image ?? null,
    emailVerified: data.emailVerified ?? null,
    sessionVersion: data.sessionVersion ?? 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  })

  const accountFromRow = (row: typeof accounts.$inferSelect): Account => ({ ...row, type: row.type ?? undefined })

  return {
    verification: {
      async get(id) {
        const [record] = await db.select().from(verification).where(eq(verification.id, id))
        return record ?? null
      },
      async set(record, expectedVersion) {
        const written =
          expectedVersion === null
            ? await db.insert(verification).values(record).onConflictDoNothing().returning()
            : await db
                .update(verification)
                .set(record)
                .where(and(eq(verification.id, record.id), eq(verification.version, expectedVersion)))
                .returning()
        return written.length > 0
      },
      async deleteExpired(now) {
        await db.delete(verification).where(lte(verification.expiresAt, now))
      },
    },

    async getUser(id) {
      const [user] = await db.select().from(users).where(eq(users.id, id))
      return user ?? null
    },

    async getUserByEmail(email) {
      const [user, other] = await db.select().from(users).where(emailMatches(users.email, email)).limit(2)
      if (other) throw new Error('Multiple users have the same normalized email.')
      return user ?? null
    },

    async getUserByAccount(provider, providerAccountId) {
      const [row] = await db
        .select({ user: users })
        .from(users)
        .innerJoin(accounts, eq(users.id, accounts.userId))
        .where(byAccount({ provider, providerAccountId }))
      return row?.user ?? null
    },

    async getAccounts(userId) {
      return (await db.select().from(accounts).where(eq(accounts.userId, userId))).map(accountFromRow)
    },

    async getUserAndAccounts(userId) {
      const rows = await db
        .select({ user: users, account: accounts })
        .from(users)
        .leftJoin(accounts, eq(users.id, accounts.userId))
        .where(eq(users.id, userId))
      return rows[0]
        ? { user: rows[0].user, accounts: rows.flatMap(({ account }) => (account ? [accountFromRow(account)] : [])) }
        : null
    },

    createUserWithAccount({ user, account, claimEmail }) {
      return orConflict(
        atomic({ claimEmail }, [
          (client) => client.insert(users).values(newUser(user)).returning(),
          (client) =>
            client
              .insert(accounts)
              .values({ type: 'oauth', ...account, userId: ownerIf(user.id, claimEmail) })
              .returning(),
        ]).then(([[created]]) => created),
      )
    },

    commitSignIn({ expected, account, isNewAccount, update, claimEmail }) {
      const userId = ownerIf(
        expected.id,
        claimEmail,
        matches(users.email, expected.email),
        matches(users.emailVerified, expected.emailVerified),
        users.role && matches(users.role, expected.role),
        matches(users.sessionVersion, expected.sessionVersion),
      )
      const owned = ownAccount(expected.id, account)
      return orConflict(
        atomic({ userId: expected.id, claimEmail }, [
          (client) =>
            isNewAccount
              ? client
                  .insert(accounts)
                  .values({ type: 'oauth', ...account, userId })
                  .returning()
              : client
                  .update(accounts)
                  .set({ ...tokenChanges(account), userId })
                  .where(owned)
                  .returning(),
          (client) =>
            client
              .update(users)
              .set({ ...update, updatedAt: new Date() })
              .where(and(eq(users.id, expected.id), found(accounts, owned)))
              .returning(),
        ]).then(([, [user]]) => user),
      )
    },

    async unlinkAccount({ userId, provider, providerAccountId, loginProviders }) {
      const target = byAccount({ provider, providerAccountId })
      const others = and(eq(accounts.userId, userId), not(target))
      const removable = and(
        eq(accounts.userId, userId),
        target,
        found(accounts, others),
        loginProviders.includes(provider)
          ? found(accounts, and(others, inArray(accounts.provider, [...loginProviders])))
          : undefined,
      )
      const provesEmail = and(
        others,
        eq(accounts.provider, 'email'),
        eq(accounts.providerAccountId, sql`lower(trim(${users.email}))`),
      )
      const [, removed, remaining] = (await atomic({ userId }, [
        (client) =>
          client
            .update(users)
            .set({ emailVerified: false, updatedAt: new Date() })
            .where(
              and(
                eq(users.id, userId),
                eq(users.emailVerified, true),
                found(accounts, removable),
                not(found(accounts, provesEmail)),
              ),
            )
            .returning(),
        (client) => client.delete(accounts).where(removable).returning(),
        (client) => client.select().from(accounts).where(eq(accounts.userId, userId)),
      ])) as [unknown, Account[], Account[]]
      if (removed.length) return 'unlinked'
      if (
        !remaining.some((account) => account.provider === provider && account.providerAccountId === providerAccountId)
      )
        return 'not_found'
      return remaining.length === 1 ? 'last_account' : 'last_login'
    },

    async rotateAccount(expected, next) {
      const written = await db
        .update(accounts)
        .set(tokenChanges(next))
        .where(
          and(
            ownAccount(expected.userId, expected),
            ...rotationFields.map((key) => matches(accounts[key], expected[key])),
          ),
        )
        .returning()
      return written.length > 0
    },

    async incrementSessionVersion(id) {
      const written = await db
        .update(users)
        .set({ sessionVersion: sql`${users.sessionVersion} + 1`, updatedAt: new Date() })
        .where(eq(users.id, id))
        .returning()
      return written.length > 0
    },

    async createUser(data) {
      const user = newUser(data)
      const { id, email } = user
      const [[created], taken] = await atomic({ claimEmail: email }, [
        (client) => client.insert(users).values(user).returning(),
        ...(email
          ? [
              (client: Database) =>
                client
                  .delete(users)
                  .where(and(eq(users.id, id), not(available(id, email))))
                  .returning(),
            ]
          : []),
      ])
      if (taken?.length) throw new Error('A user with this ID or email already exists.')
      return created
    },

    async updateUser({ id, ...data }) {
      const { sessionVersion: _version, ...changes }: Partial<User> = data
      const email = changes.email?.trim().toLowerCase() ?? null
      const [[user], [current]] = await atomic({ userId: id, claimEmail: email }, [
        (client) =>
          client
            .update(users)
            .set({
              ...changes,
              ...(changes.email !== undefined && {
                email,
                emailVerified:
                  changes.emailVerified === undefined
                    ? sql`case when ${email === null ? isNull(users.email) : emailMatches(users.email, email)} then ${users.emailVerified} else false end`
                    : changes.emailVerified,
              }),
              updatedAt: new Date(),
            })
            .where(and(eq(users.id, id), email ? available(id, email) : undefined))
            .returning(),
        (client) => client.select({ id: users.id }).from(users).where(eq(users.id, id)),
      ])
      if (!user) throw new Error(current ? 'Email already exists' : 'User not found')
      return user
    },

    async deleteUser(id) {
      await atomic({ userId: id }, [
        (client) => client.delete(accounts).where(eq(accounts.userId, id)).returning(),
        (client) => client.delete(users).where(eq(users.id, id)).returning(),
      ])
    },
  }
}

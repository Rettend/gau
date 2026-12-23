import type { drizzle as drizzleD1 } from 'drizzle-orm/d1'
import { defineRelations } from 'drizzle-orm'
import { drizzle as drizzleSQLite } from 'drizzle-orm/better-sqlite3'
import { drizzle as drizzleLibsql } from 'drizzle-orm/libsql'
import { bigint, boolean, integer as pgInteger, pgSchema, text as pgText, timestamp, uuid } from 'drizzle-orm/pg-core'
import { drizzle as drizzlePg } from 'drizzle-orm/pglite'
import { integer, snakeCase, text } from 'drizzle-orm/sqlite-core'
import { expectTypeOf } from 'vite-plus/test'
import { DrizzleAdapter } from '../../../src/adapters/drizzle'
import { gauSchema as pgGauSchema } from '../../../src/adapters/drizzle/pg/index'
import { gauSchema as sqliteGauSchema } from '../../../src/adapters/drizzle/sqlite/index'

// Compiled by check:test. These calls deliberately exercise the public signature,
// including invalid schemas that must never be accepted through broad generics.
export function checkDrizzleSchemas(d1: ReturnType<typeof drizzleD1>) {
  const userColumns = () => ({
    id: text()
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: text(),
    email: text().unique(),
    image: text(),
    emailVerified: integer({ mode: 'boolean' }),
    sessionVersion: integer().notNull().default(0),
    createdAt: integer({ mode: 'timestamp' }).notNull(),
    updatedAt: integer({ mode: 'timestamp' }).$defaultFn(() => new Date()),
  })
  const users = snakeCase.table('members', {
    ...userColumns(),
    role: text().$type<'admin' | 'user'>().default('user'),
    nickname: text(),
  })
  const accounts = snakeCase.table('identities', {
    userId: text()
      .notNull()
      .references(() => users.id),
    provider: text().notNull(),
    providerAccountId: text().notNull(),
    type: text().notNull(),
    accessToken: text(),
    refreshToken: text(),
    expiresAt: integer(),
    idToken: text(),
    tokenType: text(),
    scope: text(),
    sessionState: text(),
    createdAt: integer({ mode: 'timestamp' }).$defaultFn(() => new Date()),
  })
  const verification = snakeCase.table('verification', {
    id: text().primaryKey(),
    value: text().notNull(),
    expiresAt: integer().notNull(),
    version: integer().notNull(),
  })
  const relations = defineRelations({ users, accounts }, (r) => ({
    users: { accounts: r.many.accounts({ from: r.users.id, to: r.accounts.userId }) },
  }))
  DrizzleAdapter(drizzleSQLite.mock(), { users, accounts, verification })
  DrizzleAdapter(drizzleLibsql.mock({ relations }), { users, accounts, verification })
  DrizzleAdapter(d1, { users, accounts, verification })

  const auth = pgSchema('auth')
  const pgUserColumns = () => ({
    id: uuid().primaryKey(),
    name: pgText(),
    email: pgText(),
    image: pgText(),
    emailVerified: boolean(),
    sessionVersion: pgInteger().notNull().default(0),
    createdAt: timestamp().defaultNow(),
    updatedAt: timestamp().notNull(),
  })
  const pgUsers = auth.table('members', {
    ...pgUserColumns(),
    role: pgText().$type<'admin' | 'user'>(),
    nickname: pgText(),
  })
  const pgAccounts = auth.table('identities', {
    userId: uuid().notNull(),
    provider: pgText().notNull(),
    providerAccountId: pgText().notNull(),
    type: pgText(),
    accessToken: pgText(),
    refreshToken: pgText(),
    expiresAt: pgInteger(),
    idToken: pgText(),
    tokenType: pgText(),
    scope: pgText(),
  })
  const pgVerification = auth.table('verification', {
    id: pgText().primaryKey(),
    value: pgText().notNull(),
    expiresAt: bigint({ mode: 'number' }).notNull(),
    version: pgInteger().notNull(),
  })
  const pgRelations = defineRelations({ pgUsers, pgAccounts }, (r) => ({
    pgUsers: { accounts: r.many.pgAccounts({ from: r.pgUsers.id, to: r.pgAccounts.userId }) },
  }))
  DrizzleAdapter(drizzlePg.mock({ relations: pgRelations }), {
    users: pgUsers,
    accounts: pgAccounts,
    verification: pgVerification,
  })

  const numericId = snakeCase.table('numeric_id', { ...userColumns(), id: integer().primaryKey() })
  // @ts-expect-error gau IDs are strings
  DrizzleAdapter(drizzleSQLite.mock(), { users: numericId, accounts, verification })
  const nullableId = snakeCase.table('nullable_id', { ...userColumns(), id: text() })
  // @ts-expect-error gau IDs must be non-null
  DrizzleAdapter(drizzleSQLite.mock(), { users: nullableId, accounts, verification })
  const numericVerified = snakeCase.table('numeric_verified', { ...userColumns(), emailVerified: integer() })
  // @ts-expect-error emailVerified must map to a boolean
  DrizzleAdapter(drizzleSQLite.mock(), { users: numericVerified, accounts, verification })
  const stringTimestamp = auth.table('string_timestamp', {
    ...pgUserColumns(),
    updatedAt: timestamp({ mode: 'string' }),
  })
  // @ts-expect-error gau writes JavaScript Dates
  DrizzleAdapter(drizzlePg.mock(), { users: stringTimestamp, accounts: pgAccounts, verification: pgVerification })
  // @ts-expect-error database and tables must use the same dialect
  DrizzleAdapter(drizzlePg.mock(), { users, accounts, verification })
  // @ts-expect-error cannot mix SQLite users with PostgreSQL accounts
  DrizzleAdapter(drizzleSQLite.mock(), { users, accounts: pgAccounts, verification: pgVerification })
  // @ts-expect-error missing auth columns
  DrizzleAdapter(drizzleSQLite.mock(), {
    users: snakeCase.table('incomplete', { id: text().primaryKey() }),
    accounts,
    verification,
  })
  const { sessionVersion: _version, ...unversioned } = userColumns()
  // @ts-expect-error the session version is required
  DrizzleAdapter(drizzleSQLite.mock(), { users: snakeCase.table('unversioned', unversioned), accounts, verification })
  // @ts-expect-error the verification table is required
  DrizzleAdapter(drizzleSQLite.mock(), { users, accounts })
}

export function checkBuiltSchemas() {
  const pg = pgGauSchema({
    tableNames: { users: 'members', accounts: 'identities', verification: 'challenges' },
    userColumns: () => ({ nickname: pgText().$type<'one' | 'two'>().notNull().default('one') }),
  })
  DrizzleAdapter(drizzlePg.mock(), pg)
  expectTypeOf(pg.users.$inferSelect.nickname).toEqualTypeOf<'one' | 'two'>()
  expectTypeOf(pg.users.$inferInsert.nickname).toEqualTypeOf<'one' | 'two' | undefined>()
  expectTypeOf(pg.users.$inferSelect.sessionVersion).toEqualTypeOf<number>()
  expectTypeOf(pg.users._.name).toEqualTypeOf<'members'>()

  const sqlite = sqliteGauSchema({
    tableNames: { users: 'members', accounts: 'identities', verification: 'challenges' },
    userColumns: () => ({ nickname: text().$type<'one' | 'two'>().notNull().default('one') }),
  })
  DrizzleAdapter(drizzleSQLite.mock(), sqlite)
  DrizzleAdapter(drizzleLibsql.mock(), sqlite)
  expectTypeOf(sqlite.users.$inferSelect.nickname).toEqualTypeOf<'one' | 'two'>()
  expectTypeOf(sqlite.users.$inferInsert.nickname).toEqualTypeOf<'one' | 'two' | undefined>()
  expectTypeOf(sqlite.users.$inferSelect.sessionVersion).toEqualTypeOf<number>()
  expectTypeOf(sqlite.accounts._.name).toEqualTypeOf<'identities'>()

  // @ts-expect-error extra columns cannot replace auth columns
  pgGauSchema({ userColumns: () => ({ id: pgText() }) })
  // @ts-expect-error extra columns cannot replace auth columns
  sqliteGauSchema({ userColumns: () => ({ sessionVersion: integer() }) })
  // @ts-expect-error extra columns must use the SQLite dialect
  sqliteGauSchema({ userColumns: () => ({ nickname: pgText() }) })
}

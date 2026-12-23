import type { AnyPgColumn, AnyPgColumnBuilder } from 'drizzle-orm/pg-core'
import type { ExtraColumns, SchemaOptions, SchemaTableNames } from '../schema'
import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  index,
  integer,
  primaryKey,
  snakeCase,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { schemaOptions } from '../schema'

type Options = SchemaOptions<AnyPgColumnBuilder>
type Table<Name extends string, Columns extends Record<string, AnyPgColumnBuilder>> = ReturnType<
  typeof snakeCase.table<Name, Columns>
>
type Schema<T extends Options> = {
  users: Table<SchemaTableNames<T>['users'], ExtraColumns<T, AnyPgColumnBuilder> & ReturnType<typeof userColumns>>
  accounts: Table<SchemaTableNames<T>['accounts'], ReturnType<typeof accountColumns>>
  verification: Table<SchemaTableNames<T>['verification'], ReturnType<typeof verificationColumns>>
}

/**
 * Define the PostgreSQL tables for gau. Extra user columns must be nullable,
 * have defaults, or be supplied on every user creation.
 */
export function gauSchema(): Schema<{}>
export function gauSchema<const T extends Options>(options: T): Schema<T>
export function gauSchema<T extends Options>(options?: T): Schema<T> {
  const { names, userColumns: extra } = schemaOptions<AnyPgColumnBuilder, T>(options)

  const users = snakeCase.table(names.users, { ...extra, ...userColumns() }, ({ email }) => [
    uniqueIndex(`${names.users}_normalized_email_idx`).on(sql`lower(trim(${sql.identifier(email.name)}))`),
  ])
  const accounts = snakeCase.table(
    names.accounts,
    accountColumns(() => users.id),
    ({ provider, providerAccountId, userId }) => [
      primaryKey({ columns: [provider, providerAccountId] }),
      uniqueIndex(`${names.accounts}_user_id_provider_idx`).on(userId, provider),
    ],
  )
  const verification = snakeCase.table(names.verification, verificationColumns(), ({ expiresAt }) => [
    index(`${names.verification}_expires_at_idx`).on(expiresAt),
  ])
  return { users, accounts, verification }
}

function userColumns() {
  return {
    id: uuid().primaryKey(),
    name: text(),
    email: text(),
    image: text(),
    emailVerified: boolean(),
    role: text(),
    sessionVersion: integer().notNull().default(0),
    createdAt: timestamp().notNull(),
    updatedAt: timestamp().notNull(),
  }
}

function accountColumns(userId: () => AnyPgColumn) {
  return {
    userId: uuid().notNull().references(userId, { onDelete: 'cascade' }),
    provider: text().notNull(),
    providerAccountId: text().notNull(),
    type: text(),
    refreshToken: text(),
    accessToken: text(),
    expiresAt: bigint({ mode: 'number' }),
    tokenType: text(),
    scope: text(),
    idToken: text(),
  }
}

function verificationColumns() {
  return {
    id: text().primaryKey(),
    value: text().notNull(),
    expiresAt: bigint({ mode: 'number' }).notNull(),
    version: integer().notNull(),
  }
}

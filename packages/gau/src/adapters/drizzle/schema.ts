import type { TableConfig, UpdateTableConfig } from 'drizzle-orm'
import type { AnyPgColumn, PgTableWithColumns } from 'drizzle-orm/pg-core'
import type { AnySQLiteColumn, SQLiteTableWithColumns } from 'drizzle-orm/sqlite-core'
import type { VerificationRecord } from '../../core/verification'

interface UserRow {
  id: string
  name: string | null
  email: string | null
  image: string | null
  emailVerified: boolean | null
  sessionVersion: number
  createdAt: Date | null
  updatedAt: Date | null
}

interface AccountRow {
  userId: string
  provider: string
  providerAccountId: string
  type: string | null
  refreshToken: string | null
  accessToken: string | null
  expiresAt: number | null
  tokenType: string | null
  scope: string | null
  idToken: string | null
}

// Describe the fields gau reads and writes, while allowing extra application columns.
// Auth fields must be writable; IDs must be non-null strings.
type ColumnConfig<T> = {
  data: NonNullable<T>
  notNull: null extends T ? boolean : true
  generated: undefined
  identity: undefined
}

type SQLiteColumns<T> = { [K in keyof T]: AnySQLiteColumn<ColumnConfig<T[K]>> }
type PostgresColumns<T> = { [K in keyof T]: AnyPgColumn<ColumnConfig<T[K]>> }

// Built from Drizzle's own config, because its fields differ between 1.0 versions.
type SQLiteAuthTable<T> = SQLiteTableWithColumns<
  UpdateTableConfig<TableConfig, { dialect: 'sqlite'; columns: SQLiteColumns<T> }>
>

type PostgresAuthTable<T> = PgTableWithColumns<
  UpdateTableConfig<TableConfig, { dialect: 'pg'; columns: PostgresColumns<T> }>
>

export interface SQLiteTables {
  users: SQLiteAuthTable<UserRow> & { role?: AnySQLiteColumn<ColumnConfig<string | null>> }
  accounts: SQLiteAuthTable<AccountRow>
  verification: SQLiteAuthTable<VerificationRecord>
}

export interface PostgresTables {
  users: PostgresAuthTable<UserRow> & { role?: AnyPgColumn<ColumnConfig<string | null>> }
  accounts: PostgresAuthTable<AccountRow>
  verification: PostgresAuthTable<VerificationRecord>
}

interface GauTableNames {
  users: string
  accounts: string
  verification: string
}

export interface SchemaOptions<ColumnBuilder> {
  tableNames?: Partial<GauTableNames>
  userColumns?: () => Record<string, ColumnBuilder> & Partial<Record<keyof UserRow | 'role', never>>
}

export type ExtraColumns<Options, ColumnBuilder> = Options extends {
  userColumns: () => infer Columns extends Record<string, ColumnBuilder>
}
  ? Columns
  : Record<never, never>

const defaultTableNames = {
  users: 'auth_users',
  accounts: 'auth_accounts',
  verification: 'verification',
} as const

type TableName<Names, Key extends keyof GauTableNames> =
  Names extends Partial<GauTableNames>
    ? Key extends keyof Names
      ? Exclude<Names[Key], undefined> | (undefined extends Names[Key] ? (typeof defaultTableNames)[Key] : never)
      : (typeof defaultTableNames)[Key]
    : (typeof defaultTableNames)[Key]

export type SchemaTableNames<Options extends { tableNames?: Partial<GauTableNames> }> = {
  [Key in keyof GauTableNames]: TableName<Options['tableNames'], Key>
}

export function schemaOptions<ColumnBuilder, Options extends SchemaOptions<ColumnBuilder>>(options?: Options) {
  const names = {
    users: options?.tableNames?.users ?? defaultTableNames.users,
    accounts: options?.tableNames?.accounts ?? defaultTableNames.accounts,
    verification: options?.tableNames?.verification ?? defaultTableNames.verification,
  } as SchemaTableNames<Options>
  const userColumns = (options?.userColumns?.() ?? {}) as ExtraColumns<Options, ColumnBuilder>
  return { names, userColumns }
}

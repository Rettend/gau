import type { Adapter } from '../../core/types'
import type { PostgresDatabase } from './pg'
import type { PostgresTables, SQLiteTables } from './schema'
import type { SQLiteDatabase } from './sqlite'
import { is } from 'drizzle-orm'
import { PgAsyncDatabase } from 'drizzle-orm/pg-core'
import { SQLiteAsyncDatabase } from 'drizzle-orm/sqlite-core'
import { postgresDialect } from './pg'
import { drizzleAdapter } from './shared'
import { sqliteDialect } from './sqlite'

/** Store users, accounts and verification records with Drizzle, in SQLite or PostgreSQL. */
export function DrizzleAdapter(db: SQLiteDatabase, tables: SQLiteTables): Adapter
export function DrizzleAdapter(db: PostgresDatabase, tables: PostgresTables): Adapter
export function DrizzleAdapter(db: SQLiteDatabase | PostgresDatabase, tables: SQLiteTables | PostgresTables): Adapter {
  if (is(db, SQLiteAsyncDatabase)) return drizzleAdapter(sqliteDialect(db as SQLiteDatabase), tables)
  if (is(db, PgAsyncDatabase))
    return drizzleAdapter(postgresDialect(db as PostgresDatabase, tables as PostgresTables), tables)
  throw new Error('Unsupported database in gau Drizzle adapter. Use SQLite or PostgreSQL.')
}

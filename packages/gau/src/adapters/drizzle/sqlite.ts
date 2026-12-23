import type { AnyRelations } from 'drizzle-orm'
import type { SQLiteAsyncDatabase } from 'drizzle-orm/sqlite-core'
import type { Database, Dialect } from './shared'
import { hasCause } from './shared'

export type SQLiteDatabase = SQLiteAsyncDatabase<'sync' | 'async', unknown, AnyRelations>

type SyncDatabase = SQLiteAsyncDatabase<'sync', unknown, AnyRelations>
const isSync = (db: SQLiteDatabase): db is SyncDatabase => db._.resultKind === 'sync'

export function sqliteDialect(sqlite: SQLiteDatabase): Dialect {
  const db = sqlite as Database
  return {
    db,
    // SQLite runs one write transaction at a time, so there is nothing to lock.
    async atomic(_lock, steps) {
      if ('batch' in db && typeof db.batch === 'function') return db.batch(steps.map((step) => step(db)))
      if (isSync(sqlite))
        return sqlite.transaction((tx) => steps.map((step) => (step(tx as unknown as Database) as any).all()))
      return db.transaction(async (tx) => {
        const results = []
        for (const step of steps) results.push(await step(tx))
        return results
      })
    },
    // libSQL, better-sqlite3, Bun and D1 all pass on SQLite's own messages.
    isUniqueViolation: (error) => hasCause(error, (cause) => cause.message.includes('UNIQUE constraint failed')),
    isNullViolation: (error, table, column) =>
      hasCause(error, (cause) => cause.message.includes(`NOT NULL constraint failed: ${table}.${column}`)),
  }
}

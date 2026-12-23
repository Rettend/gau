import type { AnyRelations } from 'drizzle-orm'
import type { PgAsyncDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import type { PostgresTables } from './schema'
import type { Database, Dialect } from './shared'
import { entityKind, eq, sql } from 'drizzle-orm'
import { hasCause } from './shared'

export type PostgresDatabase = PgAsyncDatabase<PgQueryResultHKT, AnyRelations>

interface BatchSession {
  batch: (queries: unknown[]) => Promise<any[]>
}

// Importing Drizzle's `NeonHttpSession` would load the Neon driver in every app.
const isNeonHttp = (session: object): session is BatchSession =>
  Reflect.get(session.constructor, entityKind) === 'NeonHttpSession'

// Bun's client keeps the SQLSTATE in `errno`; the others use `code`.
const hasState = (error: { code?: unknown; errno?: unknown }, state: string) =>
  error.code === state || error.errno === state

export function postgresDialect(db: PostgresDatabase, { users }: PostgresTables): Dialect {
  return {
    db: db as unknown as Database,
    async atomic({ userId, claimEmail }, steps) {
      // The locks come first in statements of their own, so the writes after them read what earlier transactions committed.
      const locks = [
        // One user's email and another user's `email` account are in different tables, so no unique index covers both.
        ...(claimEmail
          ? [
              (client: PostgresDatabase) =>
                client.execute(sql`select pg_advisory_xact_lock(hashtextextended(${claimEmail}, 0))`),
            ]
          : []),
        ...(userId
          ? [
              (client: PostgresDatabase) =>
                client.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update'),
            ]
          : []),
      ]
      const queries = [...locks, ...(steps as unknown as ((client: PostgresDatabase) => any)[])]
      const { session } = db._
      if (isNeonHttp(session)) {
        const results = await session.batch([
          db.execute(sql`set transaction isolation level read committed`),
          ...queries.map((query) => query(db)),
        ])
        return results.slice(1 + locks.length)
      }
      return db.transaction(
        async (tx) => {
          const results = []
          for (const query of queries) results.push(await query(tx))
          return results.slice(locks.length)
        },
        { isolationLevel: 'read committed' },
      )
    },
    isUniqueViolation: (error) => hasCause(error, (cause) => hasState(cause, '23505')),
    isNullViolation: (error, _table, column) =>
      hasCause(
        error,
        (cause) =>
          hasState(cause, '23502') &&
          (('column' in cause && cause.column === column) || ('column_name' in cause && cause.column_name === column)),
      ),
  }
}

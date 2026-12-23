import { fileURLToPath } from 'node:url'
import { exportSql } from 'drizzle-kit/cli'

export async function schemaSql(dialect: 'postgresql' | 'sqlite', fixture: URL) {
  const schema = fileURLToPath(fixture).replaceAll('\\', '/')
  const result = await exportSql({ dialect, schema, sql: true })
  if (result.status === 'error')
    throw new Error(`Could not generate ${dialect} schema: ${JSON.stringify(result.error)}`)
  if (!result.statements.length)
    throw new Error(`No SQL generated for ${schema}`)
  return result.statements
}

import { text } from 'drizzle-orm/sqlite-core'
import { gauSchema } from '../../../src/adapters/drizzle/sqlite/index'

export const { users, accounts, verification } = gauSchema({
  tableNames: { users: 'test_users', accounts: 'test_accounts', verification: 'test_verification' },
  userColumns: () => ({ nickname: text().notNull().default('New user') }),
})

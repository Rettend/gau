import { text } from 'drizzle-orm/pg-core'
import { gauSchema } from '../../../src/adapters/drizzle/pg/index'

export const { users, accounts, verification } = gauSchema({
  tableNames: { users: 'test_users', accounts: 'test_accounts', verification: 'test_verification' },
  userColumns: () => ({ nickname: text().notNull().default('New user') }),
})

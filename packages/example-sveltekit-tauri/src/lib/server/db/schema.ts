import { gauSchema } from '@rttnd/gau/adapters/drizzle/sqlite'

export const { users: Users, accounts: Accounts, verification: Verification } = gauSchema({
  tableNames: { users: 'users', accounts: 'accounts' },
})

import type { Account } from '../core/types'

/** Token fields that `rotateAccount` compares with the stored account. */
export const rotationFields = ['accessToken', 'refreshToken', 'expiresAt'] as const
const tokenFields = [...rotationFields, 'idToken', 'tokenType', 'scope'] as const

/** The token fields to write. `undefined` keeps the stored value. */
export function tokenChanges(account: Partial<Account>): Partial<Pick<Account, (typeof tokenFields)[number]>> {
  return Object.fromEntries(tokenFields.filter((key) => account[key] !== undefined).map((key) => [key, account[key]]))
}

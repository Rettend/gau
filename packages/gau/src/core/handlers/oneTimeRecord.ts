import type { Auth } from '../createAuth'
import { randomToken, s256 } from '../encoding'
import { ErrorCodes, GauError } from '../errors'

export interface OneTimeRecord<T> {
  value: T
  /** False if someone else used the record first, or it has expired. */
  consume: () => Promise<boolean>
}

/** Stores a value for one later use. Only the returned secret can find it; storage keeps the secret's hash. */
export async function issueOneTimeRecord(
  auth: Auth,
  purpose: string,
  value: object,
  expiresAt: number,
): Promise<string> {
  const store = auth.adapter.verification
  const secret = randomToken()
  await store.deleteExpired(Date.now())
  const record = { id: `${purpose}:${await s256(secret)}`, value: JSON.stringify(value), expiresAt, version: 0 }
  if (!(await store.set(record, null))) throw new GauError(ErrorCodes.INTERNAL_ERROR)
  return secret
}

/** Reads a value without using it up, so the caller can check it before calling `consume`. */
export async function readOneTimeRecord<T>(
  auth: Auth,
  purpose: string,
  secret: string,
): Promise<OneTimeRecord<T> | null> {
  const store = auth.adapter.verification
  const record = await store.get(`${purpose}:${await s256(secret)}`)
  if (!record?.value || record.expiresAt <= Date.now()) return null
  return {
    value: JSON.parse(record.value) as T,
    consume: async () =>
      (await store.set({ ...record, value: '', version: record.version + 1 }, record.version)) &&
      record.expiresAt > Date.now(),
  }
}

import { getSessionGeneration } from '../token'
import { isRecord } from './request'

// Only clears abandoned attempts. The server decides what has expired.
export const ATTEMPT_TTL = 60 * 60 * 1000

export type Attempt<T> = ReturnType<typeof createAttempt<T>>

/** One unfinished flow in storage, saved with the session generation and an expiry. */
export function createAttempt<T>(
  storage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  key: string,
  scope: string,
) {
  function clear() {
    try {
      storage().removeItem(key)
    } catch {}
  }
  return {
    /** Throws when storage is unavailable. */
    save(value: T, expiresAt = Date.now() + ATTEMPT_TTL) {
      storage().setItem(key, JSON.stringify({ ...value, expiresAt, generation: getSessionGeneration(scope) }))
    },
    /** `null` when missing, unreadable or expired. Compare `generation` before acting on the result. */
    read(): (T & { generation: number }) | null {
      try {
        const stored = storage().getItem(key)
        if (stored === null) return null
        const value: unknown = JSON.parse(stored)
        if (
          isRecord(value) &&
          typeof value.generation === 'number' &&
          typeof value.expiresAt === 'number' &&
          value.expiresAt > Date.now()
        )
          return value as T & { generation: number }
      } catch {}
      clear()
      return null
    },
    clear,
  }
}

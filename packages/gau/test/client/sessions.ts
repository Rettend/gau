import type { GauSession } from '../../src'

export function guest(providers: string[] = []): Extract<GauSession, { user: null }> {
  return { user: null, session: null, accounts: null, providers, linkProviders: [] }
}

export function signedIn(id: string, providers: string[] = []): Exclude<GauSession, { user: null }> {
  return { user: { id }, session: { sub: id }, accounts: [], providers, linkProviders: [] }
}

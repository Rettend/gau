import type { EmailProvider } from '../email'
import type { OAuthProvider } from '../oauth'

export type AuthProvider = OAuthProvider | EmailProvider

export function isEmailProvider<T extends AuthProvider>(provider: T): provider is Extract<T, EmailProvider> {
  return provider.kind === 'email'
}

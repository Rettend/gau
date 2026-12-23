export interface ImpersonationSession {
  impersonatedBy?: string
  impersonationExpiresAt?: number
}

export interface ImpersonationClientActions {
  startImpersonation: (userId: string, options?: { reason?: string, ttl?: number }) => Promise<void>
  endImpersonation: () => Promise<void>
}

export function isImpersonating(session: { impersonatedBy?: unknown } | null | undefined): boolean {
  return session?.impersonatedBy != null
}

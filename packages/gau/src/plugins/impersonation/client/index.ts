import type { GauClientPlugin } from '../../../client/shared/plugins'
import type { ImpersonationClientActions } from '../shared'

export { type ImpersonationClientActions, type ImpersonationSession, isImpersonating } from '../shared'

/** Start and end impersonation using a browser cookie session. */
export function impersonationClient(): GauClientPlugin<'impersonation', {}, ImpersonationClientActions> {
  return {
    id: 'impersonation',
    setup(host) {
      return {
        actions: {
          async startImpersonation(userId, { reason, ttl } = {}) {
            await host.request('/impersonation/start', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ userId, reason, ttl }),
            })
            await host.refreshSession()
          },
          async endImpersonation() {
            await host.request('/impersonation/end', { method: 'POST' })
            await host.refreshSession()
          },
        },
      }
    },
  }
}

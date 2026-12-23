import { createAuthClient } from '@rttnd/gau/client/vanilla'
import { lastUsedProviderClient } from '@rttnd/gau/plugins/lastUsedProvider/client'

export function createTauriClient(baseUrl: string) {
  return createAuthClient({
    baseUrl,
    scheme: 'gau',
    plugins: { lastUsedProvider: lastUsedProviderClient() },
  })
}

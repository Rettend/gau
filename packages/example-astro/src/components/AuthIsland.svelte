<script lang="ts">
  import type { Session } from '../client/auth'
  import AuthProvider from '@rttnd/gau/client/svelte/AuthProvider.svelte'
  import { createPlugins, getBrowserClient } from '../client/auth'
  import SessionStatus from './SessionStatus.svelte'

  let { session, lastUsedProvider, controls = false }: {
    session: Session
    lastUsedProvider: string | null
    controls?: boolean
  } = $props()
  // svelte-ignore state_referenced_locally -- the browser client is shared for its lifetime
  const plugins = createPlugins(lastUsedProvider)
  // svelte-ignore state_referenced_locally -- the browser client is shared for its lifetime
  const client = getBrowserClient(session, plugins)
</script>

<AuthProvider {session} {client} {plugins}>
  <SessionStatus {controls} />
</AuthProvider>

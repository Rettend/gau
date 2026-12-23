<script lang="ts">
  import type { Snippet } from 'svelte'
  import { clientEnv } from '$lib/env/client'
  import AuthProvider from '@rttnd/gau/client/svelte/AuthProvider.svelte'
  import { createTauriClient } from '../../../example-shared/tauri'

  const { children }: { children: Snippet } = $props()
  const client = clientEnv.PUBLIC_API_URL && createTauriClient(clientEnv.PUBLIC_API_URL)
</script>

{#if client}
  <AuthProvider {client}>{@render children()}</AuthProvider>
{:else}
  <p class="example-muted">Set PUBLIC_API_URL to your Gau server URL to try app authentication.</p>
{/if}

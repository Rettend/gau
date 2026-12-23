<script lang='ts'>
  import { clientEnv } from '$lib/env/client'
  import AuthProvider from '@rttnd/gau/client/svelte/AuthProvider.svelte'
  import { page } from '$app/state'
  import Shell from '../../../example-shared/Shell.svelte'
  import { createTauriClient } from '../../../example-shared/tauri'
  import '@unocss/reset/tailwind.css'
  import 'virtual:uno.css'

  const { children } = $props()
  const client = createTauriClient(clientEnv.PUBLIC_API_URL ?? '/api/auth')
</script>

<AuthProvider {client}>
  <Shell framework="tauri-mobile" label="sveltekit + tauri mobile" path={page.url.pathname}>{@render children()}</Shell>
</AuthProvider>

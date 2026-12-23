<script lang='ts'>
  import { PUBLIC_API_URL } from '$env/static/public'
  import AuthProvider from '@rttnd/gau/client/svelte/AuthProvider.svelte'
  import { impersonationClient } from '@rttnd/gau/plugins/impersonation/client'
  import { lastUsedProviderClient } from '@rttnd/gau/plugins/lastUsedProvider/client'
  import { page } from '$app/state'
  import Shell from '../../../example-shared/Shell.svelte'
  import '@unocss/reset/tailwind.css'
  import 'virtual:uno.css'

  const { children, data } = $props()
  const plugins = $derived({
    impersonation: impersonationClient(),
    lastUsedProvider: lastUsedProviderClient({ initial: data.lastUsedProvider }),
  })
</script>

<AuthProvider baseUrl={PUBLIC_API_URL} session={data.session} {plugins}>
  <Shell framework="sveltekit" path={page.url.pathname}>{@render children()}</Shell>
</AuthProvider>

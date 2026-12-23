<script lang='ts'>
  import type { Snippet } from 'svelte'
  import type { GauSession } from '../../../core/types'
  import type { ProviderIds } from '../../../core/createAuth'
  import { createSvelteAuth } from '../index.svelte'
  import type { AuthClient, AuthClientOptions, ClientPluginMap } from '../../vanilla'

  type Props<TAuth = unknown> = {
    baseUrl?: string
    scheme?: string
    strategy?: AuthClientOptions['strategy']
    tokenStore?: AuthClientOptions['tokenStore']
    fetchOrigins?: string[]
    redirectTo?: string
    session?: GauSession<ProviderIds<TAuth>>
    client?: AuthClient<TAuth>
    plugins?: ClientPluginMap
    replaceUrl?: (url: string) => void | Promise<void>
    children: Snippet
  }

  const { baseUrl, scheme, strategy, tokenStore, fetchOrigins, redirectTo, session, client, plugins, replaceUrl, children }: Props = $props()
  // svelte-ignore state_referenced_locally -- init only
  const auth = createSvelteAuth({
    baseUrl, scheme, strategy, tokenStore, fetchOrigins, redirectTo, session, replaceUrl, ...(client ? { client } : { plugins }),
  })
  $effect(() => {
    if (session !== undefined)
      auth.setSession(session)
  })
</script>

{@render children()}

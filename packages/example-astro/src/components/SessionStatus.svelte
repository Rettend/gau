<script lang="ts">
  import { useAuth } from '@rttnd/gau/client/svelte'
  import { GauClientError } from '@rttnd/gau/client/vanilla'
  import { providers } from '../client/providers'
  import type { auth as serverAuth } from '../server/auth'

  let { controls }: { controls: boolean } = $props()
  const auth = useAuth<typeof serverAuth>()
  let error = $state('')
  let busy = $state(false)
  const available = $derived(auth.session.user ? auth.session.linkProviders : auth.session.providers)

  async function run(action: () => Promise<void>) {
    busy = true
    error = ''
    try {
      await action()
    } catch (cause) {
      error = cause instanceof GauClientError ? cause.message : 'Could not update the session. Try again.'
    } finally {
      busy = false
    }
  }
</script>

{#if controls}
  <div class="space-y-6">
    {#if auth.session.user}
      <div class="p-4 border border-emerald-900/30 rounded bg-zinc-800/50 flex flex-wrap gap-4 items-center justify-between backdrop-blur">
        <div>
          <h2 class="text-xl tracking-tight">&gt; {auth.session.user.name ?? auth.session.user.email ?? auth.session.user.id}</h2>
          <p class="text-sm text-zinc-400">Role: {auth.session.user.role ?? 'user'}</p>
        </div>
        <form method="post" action="/api/auth/signout?redirectTo=/" data-astro-reload>
          <button aria-label="Sign out" class="text-sm tracking-wider px-4 py-2 border border-red-900/30 rounded bg-red-900/20 transition-colors hover:border-red-800/50 hover:bg-red-900/40">/logout</button>
        </form>
      </div>
      <section class="space-y-3">
        <h3 class="text-lg tracking-wider">Linked Accounts</h3>
        <div class="flex flex-wrap gap-4">
          {#each auth.session.accounts ?? [] as { provider, canUnlink } (provider)}
            <div class="px-4 py-2 border border-emerald-900/30 rounded bg-zinc-800 flex gap-3 items-center">
              <span aria-hidden="true" class={`${providers[provider]?.icon ?? ''} size-5`}></span>
              <span>{providers[provider]?.label ?? provider}</span>
              <button
                aria-label={`Unlink ${providers[provider]?.label ?? provider}`}
                disabled={busy || !canUnlink}
                class="i-ph:x-bold transition-colors hover:text-red-400 disabled:opacity-30"
                onclick={() => run(() => auth.unlinkAccount(provider))}
              ></button>
            </div>
          {/each}
        </div>
      </section>
    {/if}
    {#if available.length}
      <section class="space-y-3">
        <h2 class="text-lg tracking-wider">{auth.session.user ? 'Link More Accounts' : 'Sign In'}</h2>
        <div class="flex flex-wrap gap-4">
          {#each available as provider (provider)}
            <a href={`/api/auth/${auth.session.user ? 'link/' : ''}${provider}?redirectTo=/account`} data-astro-reload
              class="px-4 py-2 border border-emerald-900/30 rounded bg-zinc-800 flex gap-2 items-center transition-colors hover:border-emerald-800/50 hover:bg-zinc-700">
              <span aria-hidden="true" class={`${providers[provider]?.icon ?? ''} size-5`}></span>
              <span>{providers[provider]?.label ?? provider}</span>
              {#if !auth.session.user && auth.lastUsedProvider === provider}
                <span class="example-badge">Last used</span>
              {/if}
            </a>
          {/each}
        </div>
      </section>
    {/if}
    <div class="flex flex-wrap gap-4 items-center">
      <button disabled={busy || auth.isLoading} onclick={() => run(() => auth.refresh())}
        class="text-sm px-4 py-2 border border-emerald-900/30 rounded bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50">
        {busy ? 'Updating…' : 'Refresh session'}
      </button>
      <a href="/protected" data-astro-reload class="text-sm text-zinc-400 hover:text-emerald-200">View protected page →</a>
    </div>
    {#if error}<p role="alert" class="text-sm text-red-400">{error}</p>{/if}
    <details class="text-sm p-4 border border-zinc-700 rounded bg-zinc-800/30">
      <summary class="cursor-pointer text-zinc-400">Session data</summary>
      <pre class="mt-4 overflow-x-auto">{JSON.stringify(auth.session, null, 2)}</pre>
    </details>
  </div>
{:else}
  <p class="text-sm text-zinc-500">{auth.session.user ? `Signed in as ${auth.session.user.name ?? auth.session.user.id}.` : 'Signed out.'}</p>
{/if}

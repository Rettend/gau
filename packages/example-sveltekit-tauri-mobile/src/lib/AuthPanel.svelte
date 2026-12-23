<script lang='ts'>
  import { useAuth } from '$lib/auth'
  import { GauClientError } from '@rttnd/gau/client/vanilla'
  import SessionDetails from '../../../example-shared/SessionDetails.svelte'

  const auth = useAuth()
  const providers: Record<string, { label: string, icon: string }> = {
    github: { label: 'GitHub', icon: 'i-ph:github-logo' },
    google: { label: 'Google', icon: 'i-ph:google-logo-bold' },
    microsoft: { label: 'Microsoft', icon: 'i-mdi:microsoft' },
  }
  const available = $derived(auth.session.user ? auth.session.linkProviders : auth.session.providers)
  let error = $state('')

  async function run(action: () => Promise<unknown>) {
    error = ''
    try {
      await action()
    } catch (cause) {
      error = cause instanceof GauClientError ? cause.message : 'Could not update the session. Try again.'
    }
  }
</script>

<div class='example-stack'>
  <div class='space-y-6'>
    {#if auth.session.user}
      <div
        class='p-4 border border-emerald-900/30 rounded bg-zinc-800/50 flex flex-wrap gap-4 items-center justify-between backdrop-blur'
      >
        <h2 class='text-xl tracking-tight'>> {auth.session.user.name}</h2>
        <button
          class='text-sm tracking-wider px-4 py-2 border border-red-900/30 rounded bg-red-900/20 transition-all duration-200 hover:border-red-800/50 hover:bg-red-900/40'
          onclick={() => run(() => auth.signOut())}
        >
          /logout
        </button>
      </div>
      <div>
        <h3 class='text-lg tracking-wider mb-2'>Linked Accounts</h3>
        <div class='example-row'>
          {#each auth.session.accounts ?? [] as { provider, canUnlink } (provider)}
            <div class='px-4 py-2 border border-emerald-900/30 rounded bg-zinc-800 flex gap-2 items-center justify-center'>
              <div class={`${providers[provider]?.icon ?? ''} size-5`}></div>
              <p>{providers[provider]?.label ?? provider}</p>
              <button
                class='i-ph:x-bold transition-colors hover:text-red-500 disabled:opacity-30'
                aria-label={`Unlink ${providers[provider]?.label ?? provider}`}
                disabled={!canUnlink}
                onclick={() => run(() => auth.unlinkAccount(provider))}
              >
              </button>
            </div>
          {/each}
        </div>
      </div>
    {/if}
    {#if auth.isLoading}
      <p class='example-muted'>Loading session…</p>
    {:else if available.length}
      <div class='example-stack'>
        <h3 class='text-lg tracking-wider'>{auth.session.user ? 'Link More Accounts' : 'Sign In'}</h3>
        <div class='example-row'>
          {#each available as provider (provider)}
            <button
              class='px-4 py-2 border border-emerald-900/30 rounded bg-zinc-800 flex gap-2 transition-all duration-200 items-center justify-center hover:border-emerald-800/50 hover:bg-zinc-700'
              onclick={() => run(() => auth.session.user ? auth.linkAccount(provider) : auth.signIn(provider))}
            >
              <div class={`${providers[provider]?.icon ?? ''} size-5`}></div>
              <p>{providers[provider]?.label ?? provider}</p>
              {#if !auth.session.user && auth.lastUsedProvider === provider}
                <span class='example-badge'>Last used</span>
              {/if}
            </button>
          {/each}
        </div>
      </div>
    {/if}
  </div>
  {#if error}<p role='alert' class='example-error'>{error}</p>{/if}
</div>
<SessionDetails />

import { For, Show } from 'solid-js'
import EmailForm from '~/components/EmailForm'
import { useAuth } from '~/lib/auth'
import SessionDetails from './SessionDetails'

const providerMeta: Record<string, { label: string; icon: string }> = {
  email: { label: 'Email', icon: 'i-ph:envelope' },
  github: { label: 'GitHub', icon: 'i-ph:github-logo' },
  google: { label: 'Google', icon: 'i-ph:google-logo-bold' },
  microsoft: { label: 'Microsoft', icon: 'i-mdi:microsoft' },
}

function ProviderActions(props: { link?: boolean }) {
  const auth = useAuth()
  const available = () => (props.link ? auth.session().linkProviders : auth.session().providers)

  return (
    <Show when={available()?.length}>
      <div class="example-stack">
        <h3 class="text-lg tracking-wider">{props.link ? 'Link More Accounts' : 'Sign In'}</h3>
        <div class="example-row">
          <For each={available()}>
            {(provider) =>
              provider === 'email' ? (
                <div class="w-full">
                  <EmailForm link={props.link} />
                </div>
              ) : (
                <button
                  class="px-4 py-2 border border-emerald-900/30 rounded bg-zinc-800 flex gap-2 transition-all duration-200 items-center justify-center hover:border-emerald-800/50 hover:bg-zinc-700"
                  type="button"
                  onClick={() => (props.link ? auth.linkAccount(provider) : auth.signIn(provider))}
                >
                  <div class={`${providerMeta[provider]?.icon ?? ''} size-5`} />
                  <p>{providerMeta[provider]?.label ?? provider}</p>
                  <Show when={!props.link && auth.lastUsedProvider() === provider}>
                    <span class="text-xs text-emerald-200 px-2 py-0.5 rounded bg-emerald-900/50">Last used</span>
                  </Show>
                </button>
              )
            }
          </For>
        </div>
      </div>
    </Show>
  )
}

export default function AuthPanel() {
  const auth = useAuth()

  return (
    <div class="example-stack">
      <div class="space-y-6">
        <Show when={auth.session().user} fallback={<ProviderActions />}>
          <div class="p-4 border border-emerald-900/30 rounded bg-zinc-800/50 flex flex-wrap gap-4 items-center justify-between backdrop-blur">
            <h2 class="text-xl tracking-tight">
              &gt;
              {auth.session().user?.name ?? auth.session().user?.email}
            </h2>
            <button
              class="text-sm tracking-wider px-4 py-2 border border-red-900/30 rounded bg-red-900/20 transition-all duration-200 hover:border-red-800/50 hover:bg-red-900/40"
              type="button"
              onClick={() => auth.signOut()}
            >
              /logout
            </button>
          </div>
          <div>
            <h3 class="text-lg tracking-wider mb-2">Linked Accounts</h3>
            <div class="example-row">
              <For each={auth.session().accounts}>
                {({ provider, providerAccountId, canUnlink }) => (
                  <div class="px-4 py-2 border border-emerald-900/30 rounded bg-zinc-800 flex gap-2 items-center justify-center">
                    <div class={`${providerMeta[provider]?.icon ?? ''} size-5`} />
                    <p>{provider === 'email' ? providerAccountId : providerMeta[provider]?.label ?? provider}</p>
                    <button
                      aria-label={`Unlink ${providerMeta[provider]?.label ?? provider}`}
                      class="i-ph:x-bold transition-colors hover:text-red-500 disabled:opacity-30"
                      type="button"
                      disabled={!canUnlink}
                      onClick={() => auth.unlinkAccount(provider)}
                    />
                  </div>
                )}
              </For>
            </div>
          </div>
          <ProviderActions link />
        </Show>
      </div>
      <SessionDetails />
    </div>
  )
}

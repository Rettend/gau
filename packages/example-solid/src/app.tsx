// @refresh reload
import { AuthProvider, configureServerFunctions } from '@rttnd/gau/client/solid'
import { createAuthClient } from '@rttnd/gau/client/vanilla'
import { impersonationClient } from '@rttnd/gau/plugins/impersonation/client'
import { lastUsedProviderClient } from '@rttnd/gau/plugins/lastUsedProvider/client'
import { isServer } from '@solidjs/web'
import type { ParentProps } from 'solid-js'
import { createSignal, Loading, Show, untrack } from 'solid-js'
import { clientEnv } from '~/env/client'
import { getLastUsedProvider, getSession } from '~/server/session'
import type { Auth } from '~/server/auth'
import Shell from '~/components/Shell'
import { Router } from './router'
import '@unocss/reset/tailwind.css'
import 'virtual:uno.css'

export default function App() {
  return <Router>{(props) => <AppContent>{props.children}</AppContent>}</Router>
}

function AppContent(props: ParentProps) {
  const [lastUsedProvider] = createSignal(() => getLastUsedProvider(), { deferStream: true })

  return (
    <Loading fallback={<main>Loading session…</main>}>
      <Show when={lastUsedProvider() !== undefined}>
        <Session lastUsedProvider={lastUsedProvider()}>{props.children}</Session>
      </Show>
    </Loading>
  )
}

function Session(props: ParentProps<{ lastUsedProvider: string | null }>) {
  const client = createAuthClient<Auth>({
    baseUrl: clientEnv.VITE_API_URL,
    plugins: {
      impersonation: impersonationClient(),
      // The server's value, so the server render and hydration match.
      lastUsedProvider: lastUsedProviderClient({ initial: untrack(() => props.lastUsedProvider) }),
    },
  })
  if (!isServer) configureServerFunctions({ client, endpoint: new URL('/_server', client.baseUrl).href })
  const [session] = createSignal(() => getSession(), { deferStream: true })

  return (
    <AuthProvider<Auth> session={session} client={client}>
      <Shell>{props.children}</Shell>
    </AuthProvider>
  )
}

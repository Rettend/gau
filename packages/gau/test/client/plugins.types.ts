import type { GauPlugin } from '../../src'
import type { GauClientPlugin } from '../../src/client/vanilla'
import { createAuth } from '../../src'
import { MemoryAdapter } from '../../src/adapters'
import { createMarkoAuth } from '../../src/client/marko'
import { useAuth as useSolidAuth } from '../../src/client/solid'
import { createSvelteAuth, useAuth as useSvelteAuth } from '../../src/client/svelte/index.svelte'
import { createAuthClient } from '../../src/client/vanilla'

type State = { count: number }
type Actions = { increment: () => Promise<void> }

const counter: GauPlugin<'counter', { client: { state: State, actions: Actions }, user: { label: string } }> = {
  id: 'counter',
  user: () => ({ label: 'example' }),
}
const serverOnly: GauPlugin<'serverOnly', { session: { note?: string } }> = {
  id: 'serverOnly',
  session: { toClient: () => ({ note: 'example' }) },
}
const auth = createAuth({ adapter: MemoryAdapter(), providers: [], plugins: [counter, serverOnly] })
const plugin: GauClientPlugin<'counter', State, Actions> = {
  id: 'counter',
  setup(host) {
    return {
      state: { count: 0 },
      actions: { async increment() { host.setState({ count: 1 }) } },
    }
  },
}
const plugins = { counter: plugin }

export async function vanillaClientTypes() {
  const inferred = createAuthClient({ baseUrl: '/api/auth', plugins })
  const typed = createAuthClient<typeof auth>({ baseUrl: '/api/auth', plugins })
  const withoutPlugins = createAuthClient({ baseUrl: '/api/auth' })
  const count: number = inferred.count
  const label: string | undefined = typed.session.user?.label
  // @ts-expect-error Columns added to the server User are not sent to the client.
  void typed.session.user?.plan
  const note: string | undefined = typed.session.session?.note
  await typed.increment()
  await inferred.pluginActions.increment()
  typed.onPluginStateChange((state) => {
    const count: number = state.count
    return count
  })
  // @ts-expect-error The server declares a client plugin, so plugins are required.
  createAuthClient<typeof auth>({ baseUrl: '/api/auth' })
  // @ts-expect-error A client plugin with the matching ID is required.
  createAuthClient<typeof auth>({ baseUrl: '/api/auth', plugins: {} })
  // @ts-expect-error The server-only plugin does not expose a client map key.
  createAuthClient<typeof auth>({ baseUrl: '/api/auth', plugins: { ...plugins, serverOnly: plugin } })
  // @ts-expect-error Plugin state is read-only.
  inferred.count = 2
  // @ts-expect-error Without plugins or auth type, plugin state is absent.
  void withoutPlugins.count
  return { count, label, note }
}

export async function frameworkClientTypes() {
  const plain = createAuth({ adapter: MemoryAdapter(), providers: [], plugins: [serverOnly] })
  createSvelteAuth<typeof plain>()
  const controller = createSvelteAuth<typeof auth>({ plugins })
  const svelte = useSvelteAuth<typeof auth>()
  const solid = useSolidAuth<typeof auth>()
  const marko = createMarkoAuth<typeof auth>({ plugins, onSession() {} })
  const counts: number[] = [controller.count, svelte.count, solid.count(), marko.pluginState.count]
  const labels: (string | undefined)[] = [svelte.session.user?.label, solid.session().user?.label]
  await svelte.increment()
  await solid.increment()
  await marko.increment()
  // @ts-expect-error The server declares a client plugin, so plugins or a preconfigured client are required.
  createSvelteAuth<typeof auth>({})
  // @ts-expect-error Typed auth with client plugins cannot use the no-options overload either.
  createSvelteAuth<typeof auth>()
  // @ts-expect-error Solid exposes an accessor, not a raw value.
  counts.push(solid.count)
  return { counts, labels }
}

export const missingMembers = {
  // @ts-expect-error Declared state needs its initial value.
  state: { id: 'state', setup: () => ({}) } satisfies GauClientPlugin<'state', State>,
  // @ts-expect-error Declared actions must be provided.
  actions: { id: 'actions', setup: () => ({ state: { count: 0 } }) } satisfies GauClientPlugin<'actions', State, Actions>,
}

export async function actionsReturnPromises() {
  const sync: GauClientPlugin<'sync', {}, { double: (value: number) => number }> = {
    id: 'sync', setup: () => ({ actions: { double: value => value * 2 } }),
  }
  const client = createAuthClient({ baseUrl: '/api/auth', plugins: { sync } })
  const result: Promise<number> = client.double(2)
  // @ts-expect-error The client runs every action asynchronously.
  const value: number = client.double(2)
  await client.unlinkAccount('removed-provider')
  // @ts-expect-error Only configured providers can sign in.
  await createAuthClient<typeof auth>({ baseUrl: '/api/auth', plugins }).signIn('removed-provider')
  return { result, value }
}

export async function suppliedClientTypes() {
  const client = createAuthClient({ baseUrl: '/api/auth', plugins })
  await createSvelteAuth({ client }).increment()
  await createMarkoAuth({ client, onSession() {} }).increment()
}

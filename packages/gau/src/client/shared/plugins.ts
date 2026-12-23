import type { GauSession, PluginsOf } from '../../core/types'
import { runAuthAction } from './request'

export interface GauClientPlugin<TId extends string = string, TState extends object = {}, TActions extends object = {}> {
  readonly id: TId
  /** Runs once per client, including during SSR. */
  setup: (host: ClientPluginHost<TState>) => ClientPluginInstance<TState, TActions>
  /** Type-only. Never set this at runtime. */
  readonly $types?: { state: TState, actions: TActions }
}

interface InstanceMembers<TState, TActions> {
  /** Initial state. Declare every state key here, even if its initial value is undefined. */
  state?: TState
  actions?: TActions
  /** Runs when a sign-in starts, before navigation. Also runs for email sign-in. */
  onSignIn?: (provider: string) => void
  /** Runs after the session changes and before session listeners. */
  onSessionChange?: (next: GauSession, previous: GauSession) => void
}

/** `state` and `actions` are required when the plugin declares them. */
export type ClientPluginInstance<TState, TActions> = InstanceMembers<TState, TActions>
  & ({} extends TState ? unknown : { state: TState })
  & ({} extends TActions ? unknown : { actions: TActions })

export interface ClientPluginHost<TState> {
  readonly baseUrl: string
  readonly session: GauSession
  /** Request an auth route with the client's credentials. Throws GauClientError on failure. */
  request: (path: `/${string}`, init?: RequestInit) => Promise<Response>
  refreshSession: () => Promise<GauSession>
  setState: (patch: Partial<TState>) => void
}

type AnyClientPlugin = GauClientPlugin<string, any, any>
export type ClientPluginMap = Record<string, AnyClientPlugin>

type TypesOf<P> = P extends { readonly $types?: infer T } ? NonNullable<T> : never
type Field<T, K extends PropertyKey> = T extends Record<K, infer V extends object> ? V : never
type Part<T, K extends PropertyKey> = [Field<T, K>] extends [never] ? {} : Field<T, K>
type ClientTypes<P> = Field<TypesOf<P>, 'client'>

export type ClientPluginsOf<TAuth> = number extends PluginsOf<TAuth>['length'] ? {} : {
  [P in PluginsOf<TAuth>[number] as [ClientTypes<P>] extends [never] ? never : P['id']]:
    GauClientPlugin<P['id'], Part<ClientTypes<P>, 'state'>, Part<ClientTypes<P>, 'actions'>>
}

type ClientField<M, K extends 'state' | 'actions'> = {
  [I in keyof M]: Field<TypesOf<M[I]>, K>
}[keyof M]
type UnionToIntersection<U> =
  (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void ? I : never
type MergeAll<U> = [U] extends [never] ? {} : UnionToIntersection<U> & {}

export type PluginStateOf<M extends ClientPluginMap> = MergeAll<ClientField<M, 'state'>>
/** The client runs every action asynchronously. */
type AsyncActions<T> = 0 extends 1 & T ? T : {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? [R] extends [Promise<unknown>] ? T[K] : (...args: A) => Promise<Awaited<R>>
    : never
}
export type PluginActionsOf<M extends ClientPluginMap> = AsyncActions<MergeAll<ClientField<M, 'actions'>>>
export type PluginsRequirement<M> = {} extends M ? unknown : { plugins: M }

type State = Readonly<Record<string, unknown>>

/** One failing listener must not stop the others or the action that notifies them. */
export function notifyListeners<T>(listeners: Iterable<T>, call: (listener: T) => void) {
  for (const listener of listeners) {
    try {
      call(listener)
    } catch (error) {
      console.error('Client listener failed', error)
    }
  }
}

export function setupClientPlugins(
  client: object,
  plugins: ClientPluginMap,
  host: Omit<ClientPluginHost<State>, 'setState'>,
) {
  const instances: Array<{ id: string, instance: ClientPluginInstance<State, object> }> = []
  const actions: Record<string, (...args: unknown[]) => Promise<unknown>> = Object.create(null)
  const listeners = new Set<(snapshot: State) => void>()
  let state: State = Object.freeze({})

  Object.defineProperties(client, {
    pluginState: { enumerable: true, get: () => state },
    pluginActions: { enumerable: true, value: actions },
    onPluginStateChange: {
      enumerable: true,
      value: (listener: (snapshot: State) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
  })

  function checkKey(id: string, key: string) {
    if (key in client)
      throw new Error(`Client plugin "${id}" adds "${key}", which already exists on the client.`)
  }

  for (const [id, plugin] of Object.entries(plugins)) {
    if (id !== plugin.id)
      throw new Error(`Client plugin map key "${id}" does not match plugin ID "${plugin.id}".`)

    let initialPatch: Record<string, unknown> | undefined
    let stateKeys: Set<string> | undefined
    const instance = plugin.setup({
      ...host,
      get session() { return host.session },
      setState(patch: State) {
        if (!stateKeys) {
          initialPatch = { ...initialPatch, ...patch }
          return
        }
        const updates = Object.entries(patch)
        for (const [key] of updates)
          if (!stateKeys.has(key))
            throw new Error(`Client plugin "${id}" did not declare state "${key}".`)
        if (!updates.some(([key, value]) => !Object.is(state[key], value))) return
        state = Object.freeze({ ...state, ...patch })
        const snapshot = state
        notifyListeners(listeners, (listener) => listener(snapshot))
      },
    })
    instances.push({ id, instance })

    const initial = { ...instance.state, ...initialPatch }
    stateKeys = new Set(Object.keys(initial))
    for (const key of stateKeys) {
      checkKey(id, key)
      Object.defineProperty(client, key, { enumerable: true, get: () => state[key] })
    }
    state = Object.freeze({ ...state, ...initial })

    for (const [key, action] of Object.entries(instance.actions ?? {})) {
      checkKey(id, key)
      if (typeof action !== 'function')
        throw new Error(`Client plugin "${id}" action "${key}" must be a function.`)
      actions[key] = (...args) => runAuthAction(async () => action(...args))
      Object.defineProperty(client, key, { enumerable: true, value: actions[key] })
    }
  }
  Object.freeze(actions)

  function notify(call: (instance: ClientPluginInstance<State, object>) => void) {
    for (const { id, instance } of instances) {
      try {
        call(instance)
      } catch (error) {
        console.error(`Client plugin "${id}" callback failed`, error)
      }
    }
  }

  return {
    onSignIn: (provider: string) => notify(instance => instance.onSignIn?.(provider)),
    onSessionChange: (next: GauSession, previous: GauSession) =>
      notify(instance => instance.onSessionChange?.(next, previous)),
  }
}

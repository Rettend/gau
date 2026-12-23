import type { Account, Auth, ClientAccount, ClientSession, ClientSessionOf, GauPlugin, GauServerSession, GauSession, GauWebLocals, PluginRouteContext, ServerSessionOf, Session, SignOutContext } from '../../src'
import { createAuth, createWebAuth, toClientSession } from '../../src'
import { MemoryAdapter } from '../../src/adapters'
import { AstroAuth } from '../../src/astro'
import { MarkoRunAuth } from '../../src/marko-run'
import { SolidAuth } from '../../src/solid'
import { SvelteKitAuth } from '../../src/sveltekit'
import { mockProvider } from '../handler'

declare module '../../src' {
  interface User {
    plan?: string | null
  }
}

type IsAny<T> = 0 extends (1 & T) ? true : false
type Assert<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

const options = { adapter: MemoryAdapter(), providers: [] }
const one: GauPlugin<'one', { api: { one: () => string } }> = { id: 'one', init: () => ({ one: () => 'one' }) }
const two: GauPlugin<'two', { api: { two: () => number } }> = { id: 'two', init: () => ({ two: () => 2 }) }
const auth = createAuth({ ...options, plugins: [one, { id: 'untyped' }, two] })
const broad: Auth = auth
const plain = createAuth(options)
export type NoAnyInAuth = Assert<true extends { [K in keyof Auth]-?: IsAny<Auth[K]> }[keyof Auth] ? false : true>
const first: string = auth.one()
const second: number = auth.two()
// @ts-expect-error API names not declared by plugins are absent.
auth.three()
// @ts-expect-error A plain auth has no inferred plugin APIs.
plain.one()
// @ts-expect-error The broad Auth type does not claim a specific plugin API.
broad.one()
void [first, second]

const projection: GauPlugin<'projection', { user: { label: string }, claims: { internalNote?: string }, session: { note: string } }> = {
  id: 'projection', user: () => ({ label: 'hello' }),
  session: { toClient: claims => ({ note: typeof claims.internalNote === 'string' ? claims.internalNote : '' }) },
}
const projected = createAuth({ ...options, providers: [mockProvider], plugins: [two, projection] as const })
export type DefaultClientSession = Assert<Equal<ClientSessionOf<unknown>, GauSession>>
export type ServerCannotHydrateClient = Assert<GauServerSession extends GauSession ? false : true>
export type ClaimsCannotHydrateClient = Assert<Session extends ClientSession ? false : true>
export type ClientCannotStandInForServer = Assert<GauSession extends GauServerSession ? false : true>
export type WidenedServerCannotHydrateClient = Assert<GauServerSession<any, any> extends GauSession<string, any, any> ? false : true>
export type ProjectedFieldIsUnknownOnServer = Assert<Equal<NonNullable<ServerSessionOf<typeof projected>['session']>['note'], unknown>>

export const missingMembers = {
  // @ts-expect-error A plugin that declares an API must return it from init.
  api: { id: 'api' } satisfies GauPlugin<'api', { api: { one: () => string } }>,
  // @ts-expect-error Returning nothing from init does not provide the API.
  empty: { id: 'empty', init() {} } satisfies GauPlugin<'empty', { api: { one: () => string } }>,
  // @ts-expect-error A plugin that declares user fields must provide them.
  user: { id: 'user' } satisfies GauPlugin<'user', { user: { label: string } }>,
  // @ts-expect-error A plugin that declares session fields must provide them.
  session: { id: 'session', session: {} } satisfies GauPlugin<'session', { session: { note: string } }>,
  optional: { id: 'optional' } satisfies GauPlugin<'optional', { session: { note?: string } }>,
}

export async function unlinkStoredProvider() {
  await projected.unlinkAccount('user', 'mock')
  await projected.unlinkAccount('user', 'removed-provider')
}

export function narrowSessions(client: GauSession, server: GauServerSession) {
  const sub: string | null = client.user ? client.session.sub : client.session
  if (client.user) {
    const accounts: ClientAccount[] = client.accounts
    void accounts
  } else {
    const accounts: null = client.accounts
    void accounts
  }
  const lists: [string[], string[]] = [client.providers, client.linkProviders]
  const linked: Account[] = server.accounts
  const id: string = server.user.id
  // @ts-expect-error The server session has no provider list.
  void server.providers
  // @ts-expect-error A guest has neither a user nor session claims.
  const invalidClient: GauSession = { user: null, session: { sub: '1' } }
  // @ts-expect-error A signed-in user must have session claims.
  const invalidServer: GauServerSession = { user: { id: '1' }, session: null }
  return { sub, lists, linked, id, invalidClient, invalidServer }
}

export async function sessionAccessors(context: PluginRouteContext | SignOutContext) {
  // @ts-expect-error toClientSession makes the client form of the server session.
  void context.getSession
  const server = await context.getServerSession()
  // @ts-expect-error A signed-out request has no session.
  void server.user
  const token: string | null | undefined = server?.accounts[0]?.accessToken
  return token
}

export async function validateProjection(token: string, request: Request) {
  const snapshot = await projected.validateSession(token)
  if (!snapshot) return
  const internalNote: string | undefined = snapshot.session.internalNote
  // @ts-expect-error A client-only field is not a typed claim on the validated session.
  const rawNote: string = snapshot.session.note
  // @ts-expect-error Validated sessions do not expose the raw token.
  const rawToken: string = snapshot.session.id
  const server: ServerSessionOf<typeof projected> = snapshot
  const safe = toClientSession(server, projected)
  // @ts-expect-error Even a client with no provider or plugin information requires projection.
  const unsafe: ClientSessionOf<unknown> = snapshot
  // @ts-expect-error The backing claim is not part of the client projection.
  void safe.session?.internalNote
  const label: string | undefined = safe.user?.label
  const note: string | undefined = safe.session?.note
  const provider: string | undefined = safe.accounts?.[0]?.provider
  // @ts-expect-error The raw server token is not in the client session.
  void safe.session?.id
  // @ts-expect-error The revocation version is not in the client user.
  void safe.user?.sessionVersion
  const plan: string | null | undefined = server.user.plan
  // @ts-expect-error Columns added to User stay on the server.
  void safe.user?.plan
  // @ts-expect-error Columns added to User are not in the default client session either.
  void ({} as GauSession).user?.plan
  // @ts-expect-error Plugin fields are absent without the plugin.
  void toClientSession(snapshot, plain).user?.label
  const web = createWebAuth(projected)
  const locals: GauWebLocals<typeof projected> = web.attach({}, request)
  const astro: ClientSessionOf<typeof projected> = await AstroAuth(projected).getSession(request)
  const marko: ServerSessionOf<typeof projected> | null = await MarkoRunAuth(projected).getServerSession(request)
  // @ts-expect-error Server helpers return the client session without added columns.
  void astro.user?.plan
  // @ts-expect-error Web locals return the client session without added columns.
  void (await locals.getSession()).user?.plan
  return { internalNote, rawNote, rawToken, unsafe, label, note, provider, plan, locals, astro, marko }
}

export async function integrationSessions(request: Request) {
  for (const gau of [SvelteKitAuth(projected), SolidAuth(projected)]) {
    const client = await gau.getSession(request)
    const server = await gau.getServerSession(request)
    const provider: string | undefined = client.accounts?.[0]?.provider
    // @ts-expect-error A linked account can be from a provider that is no longer configured.
    const configured: 'mock' | undefined = client.accounts?.[0]?.provider
    const note: string | undefined = client.session?.note
    // @ts-expect-error Plugin claim types come from the auth instance.
    const wrong: number | undefined = server?.session.internalNote
    // @ts-expect-error Only providers of the auth instance exist.
    void client.providers.includes('github')
    void [provider, configured, note, wrong]
  }
}

export function integrationsTakeAuth() {
  // @ts-expect-error Integrations take the instance from createAuth, not its options.
  void createWebAuth(options)
  // @ts-expect-error Integrations take the instance from createAuth, not its options.
  void AstroAuth(options)
}

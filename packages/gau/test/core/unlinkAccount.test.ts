import type { Adapter, UnlinkAccountOptions, UnlinkAccountResult } from '../../src'
import type { CreateAuthOptions } from '../../src/core/createAuth'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters/memory'
import { createAuth, createHandler, GauConfigError } from '../../src'
import { Discord, GitHub, Steam } from '../../src/oauth'
import { linkAccount } from '../adapters/accounts'

function providers() {
  return [
    Discord({ clientId: 'id', clientSecret: 'secret' }),
    GitHub({ clientId: 'id', clientSecret: 'secret' }),
    Steam({ linkOnly: true }),
  ] as const
}

function setup(preventUnlink?: ('discord' | 'github' | 'steam')[]) {
  const adapter = MemoryAdapter()
  const auth = createAuth({
    adapter,
    providers: [...providers()],
    linking: { preventUnlink },
    jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' },
  })
  return { auth, adapter }
}

async function linkIdentities(auth: ReturnType<typeof setup>['auth'], names = ['discord', 'github']) {
  const user = await auth.adapter.createUser({})
  for (const provider of names)
    await linkAccount(auth.adapter, { userId: user.id, provider, providerAccountId: provider })
  return user
}

async function unlinkRequest(auth: ReturnType<typeof setup>['auth'], userId: string, provider = 'discord') {
  const token = (await auth.issueSession(userId)).token
  return createHandler(auth)(new Request(`https://app.example/api/auth/unlink/${provider}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: 'https://app.example' },
  }))
}

describe('unlink policy', () => {
  afterEach(() => vi.restoreAllMocks())

  it('infers required provider IDs only from configured providers', () => {
    type Options = CreateAuthOptions<[...ReturnType<typeof providers>]>
    expectTypeOf<NonNullable<Options['linking']>['preventUnlink']>().toEqualTypeOf<readonly ('discord' | 'github' | 'steam')[] | undefined>()
    expect(() => createAuth({
      adapter: MemoryAdapter(), providers: [GitHub({ clientId: 'id', clientSecret: 'secret' })],
      // @ts-expect-error preventUnlink must not widen provider inference
      linking: { preventUnlink: ['discord'] },
    })).toThrow(GauConfigError)
  })

  it.each([{ preventUnlink: ['missing'] }, { preventUnlink: [12] }, { preventUnlink: null }, { preventUnlink: 'discord' }])('validates required provider configuration at runtime: %j', ({ preventUnlink }) => {
    expect(() => createAuth({ adapter: MemoryAdapter(), providers: [...providers()], linking: { preventUnlink: preventUnlink as any } })).toThrow(GauConfigError)
  })

  it('protects a required provider directly and through HTTP even with another usable login', async () => {
    const { auth } = setup(['discord'])
    const user = await linkIdentities(auth)
    await expect(auth.unlinkAccount(user.id, 'discord')).rejects.toMatchObject({ code: 'CANNOT_UNLINK_REQUIRED_PROVIDER', status: 400 })
    const response = await unlinkRequest(auth, user.id)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'CANNOT_UNLINK_REQUIRED_PROVIDER' } })
    expect(await auth.adapter.getAccounts(user.id)).toHaveLength(2)
  })

  it('required providers do not gate user creation, sign-in or linking other providers', async () => {
    const { auth } = setup(['discord'])
    const user = await linkIdentities(auth, ['github'])
    expect(await auth.validateSession((await auth.issueSession(user.id)).token)).toMatchObject({ user: { id: user.id } })
    expect(await auth.adapter.getAccounts(user.id)).toHaveLength(1)
  })

  it('keeps required providers during concurrent direct and HTTP unlink attempts', async () => {
    const { auth } = setup(['discord'])
    const user = await linkIdentities(auth)
    const [direct, http, ordinary] = await Promise.allSettled([
      auth.unlinkAccount(user.id, 'discord'),
      unlinkRequest(auth, user.id, 'discord'),
      auth.unlinkAccount(user.id, 'github'),
    ])
    expect(direct).toMatchObject({ status: 'rejected', reason: { code: 'CANNOT_UNLINK_REQUIRED_PROVIDER' } })
    expect(http.status).toBe('fulfilled')
    if (http.status === 'fulfilled') {
      expect(http.value.status).toBe(400)
      expect(await http.value.json()).toMatchObject({ error: { code: 'CANNOT_UNLINK_REQUIRED_PROVIDER' } })
    }
    expect(ordinary.status).toBe('fulfilled')
    expect((await auth.adapter.getAccounts(user.id)).map((account) => account.provider)).toEqual(['discord'])
  })

  it('preserves a usable login across concurrent HTTP unlink requests', async () => {
    const { auth } = setup()
    const user = await linkIdentities(auth, ['discord', 'github', 'steam'])
    const responses = await Promise.all([
      unlinkRequest(auth, user.id, 'discord'),
      unlinkRequest(auth, user.id, 'github'),
    ])
    expect(responses.map((response) => response.status).sort()).toEqual([200, 400])
    const failed = responses.find((response) => response.status === 400)!
    expect(await failed.json()).toMatchObject({ error: { code: 'CANNOT_UNLINK_LAST_LOGIN' } })
    const accounts = await auth.adapter.getAccounts(user.id)
    expect(accounts).toHaveLength(2)
    expect(accounts.filter((account) => account.provider !== 'steam')).toHaveLength(1)
  })

  it.each([{ required: undefined }, { required: [] }])('allows ordinary unlinking with default/empty required providers: %j', async ({ required }) => {
    const { auth } = setup(required)
    const user = await linkIdentities(auth)
    expect((await unlinkRequest(auth, user.id)).status).toBe(200)
    expect((await auth.adapter.getAccounts(user.id)).map(account => account.provider)).toEqual(['github'])
  })

  it.each(['steam', 'removed'])('does not count a remaining %s identity as a usable login, directly or over HTTP', async (remaining) => {
    const { auth } = setup()
    const user = await linkIdentities(auth, ['discord', remaining])
    await expect(auth.unlinkAccount(user.id, 'discord')).rejects.toMatchObject({ code: 'CANNOT_UNLINK_LAST_LOGIN' })
    const response = await unlinkRequest(auth, user.id)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'CANNOT_UNLINK_LAST_LOGIN' } })
    expect(await auth.adapter.getAccounts(user.id)).toHaveLength(2)
  })

  it('preserves the last account and reports missing accounts coherently', async () => {
    const { auth } = setup()
    const user = await linkIdentities(auth, ['steam'])
    await expect(auth.unlinkAccount(user.id, 'steam')).rejects.toMatchObject({ code: 'CANNOT_UNLINK_LAST_ACCOUNT' })
    await expect(auth.unlinkAccount(user.id, 'discord')).rejects.toMatchObject({ code: 'ACCOUNT_NOT_LINKED' })
  })

  it('does not mistake a custom link-only provider for a login provider with the same prefix', async () => {
    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [
        GitHub({ clientId: 'id', clientSecret: 'secret' }),
        { ...GitHub({ clientId: 'id', clientSecret: 'secret' }), id: 'github.linked', linkOnly: true },
      ],
      jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' },
    })
    const user = await auth.adapter.createUser({})
    await linkAccount(auth.adapter, { userId: user.id, provider: 'github', providerAccountId: 'login' })
    await linkAccount(auth.adapter, { userId: user.id, provider: 'github.linked', providerAccountId: 'extra' })
    await expect(auth.unlinkAccount(user.id, 'github')).rejects.toMatchObject({ code: 'CANNOT_UNLINK_LAST_LOGIN' })
  })

  it.each(['removed', 'link-only'])('does not count a provider changed to %s on restart', async (change) => {
    const { auth, adapter } = setup()
    const user = await linkIdentities(auth)
    const [discord, github, steam] = providers()
    const restarted = createAuth({
      adapter,
      providers: change === 'removed' ? [discord, steam] : [discord, { ...github, linkOnly: true }, steam],
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
    })
    await expect(restarted.unlinkAccount(user.id, 'discord')).rejects.toMatchObject({ code: 'CANNOT_UNLINK_LAST_LOGIN' })
  })

  it('requires one atomic adapter operation and exposes only the policy-enforcing auth method', async () => {
    const adapter = MemoryAdapter()
    expectTypeOf<Adapter['unlinkAccount']>().toEqualTypeOf<
      (options: UnlinkAccountOptions) => Promise<UnlinkAccountResult>
    >()
    expectTypeOf<'unlinkAccountSafely'>().not.toExtend<keyof Adapter>()
    const { unlinkAccount: _unlink, ...incomplete } = adapter
    // @ts-expect-error atomic unlinkAccount is required for every adapter
    expectTypeOf<typeof incomplete>().toExtend<Adapter>()
    // Extra adapter properties must not become public auth operations.
    const bypass = vi.fn()
    const custom = { ...adapter, unlinkAccountSafely: bypass }
    const auth = createAuth({ adapter: custom, providers: [...providers()], jwt: { algorithm: 'HS256', secret: 'test-auth-secret-at-least-32-bytes' } })
    const user = await linkIdentities(auth)
    expectTypeOf<'unlinkAccountSafely'>().not.toExtend<keyof typeof auth>()
    expect(auth).not.toHaveProperty('unlinkAccountSafely')
    await auth.unlinkAccount(user.id, 'discord')
    expect(bypass).not.toHaveBeenCalled()
    expect(await auth.adapter.getAccounts(user.id)).toHaveLength(1)
  })

  it.each(['before core lookup', 'before atomic delete'])('HTTP cannot unlink an account reassigned %s', async (stage) => {
    const { auth, adapter } = setup()
    const original = await linkIdentities(auth)
    const other = await auth.adapter.createUser({})
    await linkAccount(auth.adapter, { userId: other.id, provider: 'github', providerAccountId: 'other-github' })
    const reassign = async () => {
      await adapter.unlinkAccount({ userId: original.id, provider: 'discord', providerAccountId: 'discord', loginProviders: ['discord', 'github'] })
      await linkAccount(adapter, { userId: other.id, provider: 'discord', providerAccountId: 'discord' })
    }
    if (stage === 'before core lookup') {
      const validate = auth.validateSession
      vi.spyOn(auth, 'validateSession').mockImplementationOnce(async (token) => {
        const session = await validate(token)
        await reassign()
        return session
      })
    }
    else {
      const lookup = adapter.getAccounts
      vi.spyOn(adapter, 'getAccounts').mockImplementationOnce(async (...args) => {
        const accounts = await lookup(...args)
        await reassign()
        return accounts
      })
    }
    const response = await unlinkRequest(auth, original.id)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'ACCOUNT_NOT_LINKED' } })
    expect((await adapter.getUserByAccount('discord', 'discord'))?.id).toBe(other.id)
  })

  it('HTTP does not trust a stale session account count', async () => {
    const { auth, adapter } = setup()
    const user = await linkIdentities(auth, ['discord', 'github', 'steam'])
    const validate = auth.validateSession
    vi.spyOn(auth, 'validateSession').mockImplementation(async (token) => {
      const session = await validate(token)
      await adapter.unlinkAccount({
        userId: user.id,
        provider: 'github',
        providerAccountId: 'github',
        loginProviders: ['discord', 'github'],
      })
      return session
    })
    const response = await unlinkRequest(auth, user.id)
    expect(await response.json()).toMatchObject({ error: { code: 'CANNOT_UNLINK_LAST_LOGIN' } })
    expect((await auth.adapter.getAccounts(user.id)).map(account => account.provider).sort()).toEqual(['discord', 'steam'])
  })
})

import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vite-plus/test'
import { MemoryAdapter } from '../../src/adapters'
import { createAuth, createHandler } from '../../src'
import { ChatGPT, Discord, Facebook, GitHub, Google, Microsoft, OAuth2, OIDC, Steam } from '../../src/oauth'
import { microsoftFixture, microsoftIssuer, personalTenant, workObjectId } from '../oauth/microsoft.fixture'

const options = { clientId: 'client-id', clientSecret: 'client-secret' }

describe('provider IDs', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('gives every built-in provider its default ID and lets it take another', () => {
    const defaults = [GitHub(options), Google(options), Microsoft(options), Discord(options), Facebook(options), ChatGPT(options), Steam()]
    expect(defaults.map(provider => provider.id)).toEqual(['github', 'google', 'microsoft', 'discord', 'facebook', 'chatgpt', 'steam'])
    const custom = [
      GitHub({ ...options, id: 'github-work' }),
      Google({ ...options, id: 'google-work' }),
      Microsoft({ ...options, id: 'xbox' }),
      Discord({ ...options, id: 'discord-bot' }),
      Facebook({ ...options, id: 'facebook-page' }),
      ChatGPT({ ...options, id: 'chatgpt-team' }),
      Steam({ id: 'steam-community' }),
    ] as const
    expect(custom.map(provider => provider.id)).toEqual(['github-work', 'google-work', 'xbox', 'discord-bot', 'facebook-page', 'chatgpt-team', 'steam-community'])
    expectTypeOf(GitHub(options).id).toEqualTypeOf<'github'>()
    expectTypeOf(ChatGPT(options).id).toEqualTypeOf<'chatgpt'>()
    expectTypeOf(Steam().id).toEqualTypeOf<'steam'>()
    expectTypeOf(custom[2].id).toEqualTypeOf<'xbox'>()
    expectTypeOf(custom[6].id).toEqualTypeOf<'steam-community'>()
  })

  it('retains the link-only flag alongside default and custom provider IDs', () => {
    const config = { ...options, linkOnly: true } as const
    const providers = [
      GitHub(config), Google(config), Microsoft({ ...config, id: 'xbox' }), Facebook(config), Discord(config),
      ChatGPT(config), Steam({ linkOnly: true }), OIDC({ ...config, issuer: 'https://id.example', id: 'work' }),
      OAuth2({
        ...config,
        authorizationEndpoint: 'https://id.example/authorize',
        tokenEndpoint: 'https://id.example/token',
        userinfoEndpoint: 'https://id.example/me',
        mapProfile() { throw new Error('unused') },
      }),
    ] as const
    expectTypeOf<typeof providers[number]['linkOnly']>().toEqualTypeOf<true>()
    expectTypeOf<typeof providers[number]['id']>().toEqualTypeOf<'github' | 'google' | 'xbox' | 'facebook' | 'discord' | 'chatgpt' | 'steam' | 'work' | 'oauth2'>()
    expectTypeOf(Steam().linkOnly).toEqualTypeOf<boolean | undefined>()
    expect(providers.every(provider => provider.linkOnly)).toBe(true)
  })

  it('keeps a second Microsoft configuration in its own account slot from sign-in to getAccessToken', async () => {
    const { jwk, sign } = await microsoftFixture()
    const idTokens: Record<string, string> = {
      work: await sign({ aud: 'client-id', preferred_username: 'person@example.com' }),
      xbox: await sign({
        aud: 'client-id', oid: '00000000-0000-0000-4a3b-0c2d1e5f6789', name: 'Gamer', preferred_username: 'gamer@outlook.com',
        tid: personalTenant, iss: microsoftIssuer(personalTenant),
      }),
    }
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = request.url
      if (url.endsWith('/discovery/v2.0/keys')) return Response.json({ keys: [jwk] })
      if (url.endsWith('/oauth2/v2.0/token')) {
        const code = new URLSearchParams(await request.text()).get('code')!
        return Response.json({ access_token: `${code}-token`, refresh_token: `${code}-refresh`, token_type: 'Bearer', expires_in: 3600, id_token: idTokens[code] })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const auth = createAuth({
      adapter: MemoryAdapter(),
      providers: [
        Microsoft(options),
        Microsoft({ ...options, id: 'xbox', tenant: 'consumers', scopes: ['openid', 'profile', 'XboxLive.signin', 'offline_access'], linkOnly: true }),
      ],
      baseURL: 'https://app.example',
      jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
    })
    const handler = createHandler(auth)
    const jar = new Map<string, string>()
    const send = async (path: string) => {
      const response = await handler(new Request(`https://app.example${path}`, {
        headers: { Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') },
      }))
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(';', 1)
        const [name, value] = [pair!.slice(0, pair!.indexOf('=')), pair!.slice(pair!.indexOf('=') + 1)]
        if (/Max-Age=0/.test(cookie)) jar.delete(name)
        else jar.set(name, value)
      }
      return response
    }
    const authorize = async (path: string) => {
      const response = await send(path)
      expect(response.status).toBe(302)
      return new URL(response.headers.get('Location')!)
    }

    const work = await authorize('/api/auth/microsoft')
    expect(work.pathname).toBe('/common/oauth2/v2.0/authorize')
    const signedIn = await send(`/api/auth/callback/microsoft?code=work&state=${work.searchParams.get('state')}`)
    expect(signedIn.status, await signedIn.clone().text()).toBe(302)
    const owner = await auth.adapter.getUserByAccount('microsoft', workObjectId)
    expect(owner).not.toBeNull()

    expect((await send('/api/auth/xbox')).status).toBe(400)

    const xbox = await authorize('/api/auth/link/xbox')
    expect(xbox.pathname).toBe('/consumers/oauth2/v2.0/authorize')
    expect(xbox.searchParams.get('redirect_uri')).toBe('https://app.example/api/auth/callback/xbox')
    expect(xbox.searchParams.get('scope')).toBe('openid profile XboxLive.signin offline_access')
    expect((await send(`/api/auth/callback/xbox?code=xbox&state=${xbox.searchParams.get('state')}`)).status).toBe(302)

    expect(await auth.adapter.getAccounts(owner!.id)).toMatchObject([
      { provider: 'microsoft', providerAccountId: workObjectId, accessToken: 'work-token' },
      { provider: 'xbox', providerAccountId: '4a3b0c2d1e5f6789', accessToken: 'xbox-token' },
    ])
    expect(await auth.getAccessToken(owner!.id, 'xbox')).toMatchObject({ accessToken: 'xbox-token' })
    expect(await auth.getAccessToken(owner!.id, 'microsoft')).toMatchObject({ accessToken: 'work-token' })
  })
})

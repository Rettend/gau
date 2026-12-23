import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vite-plus/test'
import { Steam } from '../../../src/oauth'
import {
  steamAssertion,
  steamEndpoint,
  steamid,
  steamNamespace,
  steamSignedFields,
  steamVerification,
} from '../steam.fixture'

const redirectUri = 'https://app.example/api/auth/callback/steam'
const returnTo = `${redirectUri}?state=state`

function startContext(callbackUri: string, state = 'state') {
  return { state, callbackUri, request: new Request('https://app.example/api/auth/steam?state=evil&openid.return_to=https://evil.example') }
}

function assertionContext(url: URL) {
  return { url, returnTo, state: 'state', callbackUri: redirectUri, request: new Request(url) }
}

describe('Steam OpenID provider', () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
  beforeEach(() => {
    fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(steamVerification))
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('starts directed OpenID 2.0 sign-in without client credentials or an API key', async () => {
    const provider = Steam()
    const url = await provider.getAuthorizationUrl(startContext(redirectUri))
    expect(provider).toMatchObject({
      id: 'steam',
      kind: 'openid2',
      allowEmailAutoLink: false,
    })
    expect(url.origin + url.pathname).toBe(steamEndpoint)
    expect(Object.fromEntries(url.searchParams)).toEqual({
      'openid.ns': steamNamespace,
      'openid.mode': 'checkid_setup',
      'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
      'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
      'openid.return_to': returnTo,
      'openid.realm': 'https://app.example',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('uses a configured callback and realm, preserving callback query parameters', async () => {
    const provider = Steam({
      apiKey: 'server-secret',
      redirectUri: `${redirectUri}?tenant=one`,
      realm: 'https://app.example/api/',
      linkOnly: true,
    })
    const url = await provider.getAuthorizationUrl(startContext(provider.redirectUri!))
    expect(url.searchParams.get('openid.return_to')).toBe(`${redirectUri}?tenant=one&state=state`)
    expect(url.searchParams.get('openid.realm')).toBe('https://app.example/api/')
    expect(provider.linkOnly).toBe(true)
    expect(url.href).not.toContain('server-secret')
  })

  it.each([
    'gau://callback',
    'https://user:pass@app.example/callback',
    `${redirectUri}#fragment`,
    `${redirectUri}?state=forged`,
    `${redirectUri}?openid.mode=id_res`,
    '',
  ])('rejects unsafe callback configuration (%s)', async (callback) => {
    await expect(Steam({ redirectUri: callback }).getAuthorizationUrl(startContext(callback))).rejects.toThrow()
  })

  it.each([
    'https://evil.example',
    'https://app.example/other/',
    'https://app.example/ap',
    'https://app.example/#fragment',
    'https://app.example/?query=value',
  ])('rejects a realm that does not safely contain the callback (%s)', async (realm) => {
    await expect(Steam({ redirectUri, realm }).getAuthorizationUrl(startContext(redirectUri))).rejects.toThrow('realm')
  })

  it.each(['https://app.example/api', redirectUri])('accepts an exact realm path or a subdirectory (%s)', async (realm) => {
    await expect(Steam({ redirectUri, realm }).getAuthorizationUrl(startContext(redirectUri))).resolves.toBeInstanceOf(URL)
  })

  it('rejects missing state and empty API keys', async () => {
    await expect(Steam({ redirectUri }).getAuthorizationUrl(startContext(redirectUri, ''))).rejects.toThrow('state')
    expect(() => Steam({ apiKey: '' })).toThrow('apiKey')
    expect(() => Steam({ apiKey: ' ' })).toThrow('apiKey')
  })

  it('accepts only OpenID assertions, not OAuth codes', async () => {
    const provider = Steam()
    expectTypeOf(provider.validateCallback).parameter(0).not.toHaveProperty('code')
    await expect(provider.validateCallback(assertionContext(new URL(`${returnTo}&code=not-an-assertion`))))
      .rejects.toMatchObject({ code: 'TOKEN_INVALID' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['https', 'http'])(
    'verifies a canonical %s identity without discovering assertion-supplied URLs',
    async (scheme) => {
      const identity = `${scheme}://steamcommunity.com/openid/id/${steamid}`
      const result = await Steam().validateCallback(
        assertionContext(steamAssertion(returnTo, { identity, claimed_id: identity })),
      )
      expect(result.user).toEqual({
        id: steamid,
        name: steamid,
        email: null,
        emailVerified: null,
        avatar: null,
        raw: { steamid },
      })
      expect(result).not.toHaveProperty('tokens')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0]!
      expect(url).toBe(steamEndpoint)
      expect(init).toMatchObject({ method: 'POST', redirect: 'manual', signal: expect.any(AbortSignal) })
      const body = init!.body as URLSearchParams
      expect(body.get('openid.mode')).toBe('check_authentication')
      expect(body.get('openid.claimed_id')).toBe(identity)
      expect([...body.keys()].every((key) => key.startsWith('openid.'))).toBe(true)
      expect(body.has('state')).toBe(false)
    },
  )

  it.each([
    ['ns', undefined],
    ['ns', 'http://specs.openid.net/auth/1.1'],
    ['mode', undefined],
    ['mode', 'checkid_setup'],
    ['op_endpoint', 'https://evil.example/verify'],
    ['op_endpoint', 'http://steamcommunity.com/openid/login'],
    ['op_endpoint', `${steamEndpoint}?extra=1`],
    ['return_to', 'https://evil.example/?state=state'],
    ['identity', `https://steamcommunity.com/openid/id/76561198000000001`],
    ['claimed_id', undefined],
    ['sig', undefined],
    ['sig', ''],
    ['sig', ' '],
    ['signed', ''],
    ['signed', `${steamSignedFields.join(',')},identity`],
    ...steamSignedFields.map((field) => [field, ''] as const),
  ] as const)('rejects invalid %s=%s before any verification request', async (field, value) => {
    await expect(
      Steam().validateCallback(assertionContext(steamAssertion(returnTo, { [field]: value }))),
    ).rejects.toMatchObject({ code: 'TOKEN_INVALID' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(steamSignedFields)('requires %s to be signed', async (field) => {
    const signed = steamSignedFields.filter((value) => value !== field).join(',')
    await expect(Steam().validateCallback(assertionContext(steamAssertion(returnTo, { signed })))).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    `https://evil.example/openid/id/${steamid}`,
    `https://steamcommunity.com.evil.example/openid/id/${steamid}`,
    `https://steamcommunity.com@evil.example/openid/id/${steamid}`,
    `https://steamcommunity.com:443/openid/id/${steamid}`,
    `https://STEAMCOMMUNITY.com/openid/id/${steamid}`,
    `https://steamcommunity.com/openid/id/${steamid}/`,
    `https://steamcommunity.com/openid/id/${steamid}?x=1`,
    `https://steamcommunity.com/openid/id/${steamid}#fragment`,
    `https://steamcommunity.com/openid/id/${steamid}\n`,
    'https://steamcommunity.com/openid/id/7656119800000000',
    'https://steamcommunity.com/openid/id/765611980000000000',
    'https://steamcommunity.com/openid/id/7.656119800000000e16',
  ])('rejects noncanonical or untrusted identities (%s)', async (identity) => {
    await expect(
      Steam().validateCallback(assertionContext(steamAssertion(returnTo, { identity, claimed_id: identity }))),
    ).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['state', 'openid.identity', 'openid.sig', 'openid.ns', 'openid.unknown'])(
    'rejects duplicate %s fields',
    async (key) => {
      const url = steamAssertion(returnTo)
      if (!url.searchParams.has(key)) url.searchParams.set(key, 'first')
      url.searchParams.append(key, 'duplicate')
      await expect(Steam().validateCallback(assertionContext(url))).rejects.toThrow()
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it('accepts a callback whose origin and path differ from return_to', async () => {
    const assertion = steamAssertion(returnTo)
    const url = new URL(`http://internal:3000/auth/callback/steam${assertion.search}`)
    await expect(Steam().validateCallback(assertionContext(url))).resolves.toMatchObject({ user: { id: steamid } })
  })

  it.each(['state', 'extra', 'missing state'])(
    'requires the callback query to match return_to (%s)',
    async (change) => {
      const url = steamAssertion(returnTo)
      if (change === 'state') url.searchParams.set('state', 'wrong')
      if (change === 'extra') url.searchParams.set('extra', '1')
      if (change === 'missing state') url.searchParams.delete('state')
      await expect(Steam().validateCallback(assertionContext(url))).rejects.toThrow()
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it('maps cancellation to the existing OAuth error without contacting Steam', async () => {
    await expect(
      Steam().validateCallback(assertionContext(steamAssertion(returnTo, { mode: 'cancel' }))),
    ).rejects.toMatchObject({ code: 'OAUTH_CANCELLED' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    'is_valid:true\n',
    `ns:${steamNamespace}\nis_valid:false\n`,
    `ns:${steamNamespace}\nis_valid:true-forged\n`,
    `ns:${steamNamespace}\nnot_is_valid:true\n`,
    `ns:${steamNamespace}\nis_valid:false\nis_valid:true\n`,
    `ns:evil\nis_valid:true\n`,
  ])('rejects invalid direct-verification responses (%#)', async (body) => {
    fetchMock.mockResolvedValueOnce(new Response(body))
    await expect(Steam().validateCallback(assertionContext(steamAssertion(returnTo)))).rejects.toMatchObject({
      code: 'TOKEN_INVALID',
    })
  })

  it('accepts CRLF key-value responses and never follows verification redirects', async () => {
    fetchMock.mockResolvedValueOnce(new Response(steamVerification.replaceAll('\n', '\r\n')))
    await expect(Steam().validateCallback(assertionContext(steamAssertion(returnTo)))).resolves.toEqual({
      user: expect.objectContaining({ id: steamid }),
    })
    fetchMock.mockResolvedValueOnce(
      new Response(steamVerification, { status: 302, headers: { Location: 'https://evil.example' } }),
    )
    await expect(Steam().validateCallback(assertionContext(steamAssertion(returnTo)))).rejects.toThrow()
    fetchMock.mockRejectedValueOnce(new Error('sensitive provider details'))
    await expect(Steam().validateCallback(assertionContext(steamAssertion(returnTo)))).rejects.not.toThrow('sensitive')
  })

  it('uses the API key only on the server profile request and retains whitelisted profile data', async () => {
    const key = 'secret+server-key'
    fetchMock.mockResolvedValueOnce(new Response(steamVerification)).mockResolvedValueOnce(
      Response.json({
        response: {
          players: [
            {
              steamid,
              personaname: 'Player',
              avatarfull: 'https://avatars.example/full.jpg',
              email: 'fake@example.com',
              key,
            },
          ],
        },
      }),
    )
    const result = await Steam({ apiKey: key }).validateCallback(assertionContext(steamAssertion(returnTo)))
    expect(result.user).toEqual({
      id: steamid,
      name: 'Player',
      avatar: 'https://avatars.example/full.jpg',
      email: null,
      emailVerified: null,
      raw: { steamid, personaname: 'Player', avatarfull: 'https://avatars.example/full.jpg' },
    })
    const [input, init] = fetchMock.mock.calls[1]!
    const url = new URL(String(input))
    expect(url.origin + url.pathname).toBe('https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/')
    expect(url.searchParams.get('key')).toBe(key)
    expect(url.searchParams.get('steamids')).toBe(steamid)
    expect(init).toMatchObject({ redirect: 'manual', signal: expect.any(AbortSignal) })
    expect(JSON.stringify(result)).not.toContain(key)
    expect(JSON.stringify(result)).not.toContain('fake@example.com')
  })

  it.each([
    null,
    {},
    { response: {} },
    { response: { players: [] } },
    { response: { players: [{ steamid: '76561198000000001', personaname: 'Other' }] } },
    { response: { players: [{ steamid, personaname: '' }] } },
    { response: { players: [{ steamid, personaname: 1 }] } },
  ])('uses the SteamID as the name when the profile response is unusable (%j)', async (data) => {
    fetchMock.mockResolvedValueOnce(new Response(steamVerification)).mockResolvedValueOnce(Response.json(data))
    const result = await Steam({ apiKey: 'secret-key' }).validateCallback(assertionContext(steamAssertion(returnTo)))
    expect(result.user).toEqual({ id: steamid, name: steamid, email: null, emailVerified: null, avatar: null, raw: { steamid } })
  })

  it.each(['network', 'http', 'json'])('signs in when the profile request fails (%s)', async (failure) => {
    fetchMock.mockResolvedValueOnce(new Response(steamVerification))
    if (failure === 'network') fetchMock.mockRejectedValueOnce(new Error('offline'))
    else fetchMock.mockResolvedValueOnce(new Response('not json', { status: failure === 'http' ? 403 : 200 }))
    await expect(
      Steam({ apiKey: 'secret-key' }).validateCallback(assertionContext(steamAssertion(returnTo))),
    ).resolves.toMatchObject({ user: { id: steamid, name: steamid } })
  })
})

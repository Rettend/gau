import type { AuthUser, Built, InferredConfig, OpenID2Provider } from '../index'
import { ErrorCodes, GauConfigError, GauError } from '../../core/errors'

export interface SteamConfig {
  /** Provider ID, used in routes and stored accounts. Configure Steam twice by giving the second one its own ID. */
  id?: string
  /** Optional server-only Steam Web API key for display names and avatars. */
  apiKey?: string
  redirectUri?: string
  /** Defaults to the callback origin. Must contain the callback URL. */
  realm?: string
  linkOnly?: boolean
}

const namespace = 'http://specs.openid.net/auth/2.0'
const endpoint = 'https://steamcommunity.com/openid/login'
const identifierSelect = 'http://specs.openid.net/auth/2.0/identifier_select'
const signedFields = ['op_endpoint', 'identity', 'claimed_id', 'return_to', 'response_nonce', 'assoc_handle']
const requestTimeout = 10_000

function invalid(): never {
  throw new GauError(ErrorCodes.TOKEN_INVALID, 'Steam could not verify this sign-in. Try signing in again.')
}

function callbackUrl(value: string): URL {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error('Steam requires an HTTP(S) callback URL without credentials or a fragment')
  if ([...url.searchParams.keys()].some((key) => key === 'state' || key.startsWith('openid.')))
    throw new Error('Steam callback URLs must not contain state or OpenID parameters')
  return url
}

/** The public profile, or null when the Web API can't provide it. */
async function fetchProfile(apiKey: string, steamid: string) {
  const url = new URL('https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/')
  url.searchParams.set('key', apiKey)
  url.searchParams.set('steamids', steamid)
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(requestTimeout) })
    if (!response.ok) return null
    const data = await response.json() as { response?: { players?: Record<string, unknown>[] } }
    const player = data.response?.players?.[0]
    if (player?.steamid !== steamid || typeof player.personaname !== 'string' || !player.personaname.trim()) return null
    const avatar = typeof player.avatarfull === 'string' && player.avatarfull ? player.avatarfull : null
    // Keep only these fields, not the whole response.
    return { name: player.personaname, avatar, raw: { steamid, personaname: player.personaname, avatarfull: avatar } }
  }
  catch {
    return null
  }
}

/** Steam identity sign-in through OpenID 2.0. Steam does not issue OAuth tokens or email addresses. */
export function Steam<const TId extends string = 'steam', const TLinkOnly extends boolean = false>(config?: SteamConfig & InferredConfig<TId, TLinkOnly>): Built<OpenID2Provider<TId>, TLinkOnly>
export function Steam(config: SteamConfig = {}): OpenID2Provider {
  if (config.apiKey !== undefined && !config.apiKey.trim()) throw new GauConfigError('Steam apiKey must not be empty')
  return {
    id: config.id ?? 'steam',
    kind: 'openid2',
    redirectUri: config.redirectUri,
    linkOnly: config.linkOnly,
    allowEmailAutoLink: false,
    async getAuthorizationUrl({ state, callbackUri }) {
      const returnTo = callbackUrl(callbackUri)
      if (!state) throw new Error('Missing Steam sign-in state')
      const realm = config.realm ?? returnTo.origin
      const realmUrl = new URL(realm)
      const realmPath = realmUrl.pathname.endsWith('/') ? realmUrl.pathname : `${realmUrl.pathname}/`
      if (
        realmUrl.origin !== returnTo.origin ||
        realmUrl.username ||
        realmUrl.password ||
        realmUrl.hash ||
        realmUrl.search ||
        (returnTo.pathname !== realmUrl.pathname && !returnTo.pathname.startsWith(realmPath))
      )
        throw new Error('Steam realm must contain the callback URL')
      returnTo.searchParams.set('state', state)
      const url = new URL(endpoint)
      for (const [key, value] of Object.entries({
        ns: namespace,
        mode: 'checkid_setup',
        identity: identifierSelect,
        claimed_id: identifierSelect,
        return_to: returnTo.href,
        realm,
      }))
        url.searchParams.set(`openid.${key}`, value)
      return url
    },
    async validateCallback({ url, returnTo }) {
      const params = url.searchParams
      for (const key of params.keys()) {
        if ((key === 'state' || key.startsWith('openid.')) && params.getAll(key).length !== 1) invalid()
      }
      if (!params.get('state') || params.get('openid.ns') !== namespace) invalid()
      // A proxy can change the origin and path this server sees, so only the query is compared.
      const query = new URLSearchParams([...params].filter(([key]) => !key.startsWith('openid.')))
      if (query.toString() !== new URL(returnTo).searchParams.toString()) invalid()
      if (params.get('openid.mode') === 'cancel') throw new GauError(ErrorCodes.OAUTH_CANCELLED)
      if (
        params.get('openid.mode') !== 'id_res' ||
        params.get('openid.op_endpoint') !== endpoint ||
        params.get('openid.return_to') !== returnTo
      )
        invalid()
      // Pin discovery trust to Steam's published endpoint and canonical identity URL.
      // Never discover or contact an assertion-supplied endpoint or claimed identity.
      const identity = params.get('openid.claimed_id') ?? ''
      const match = /^https?:\/\/steamcommunity\.com\/openid\/id\/([0-9]{17})$/.exec(identity)
      if (!match || params.get('openid.identity') !== identity) invalid()
      const signed = (params.get('openid.signed') ?? '').split(',')
      if (
        new Set(signed).size !== signed.length ||
        !params.get('openid.sig')?.trim() ||
        signedFields.some((field) => !params.get(`openid.${field}`) || !signed.includes(field))
      )
        invalid()
      const body = new URLSearchParams()
      for (const [key, value] of params) {
        if (key.startsWith('openid.')) body.set(key, value)
      }
      body.set('openid.mode', 'check_authentication')
      // Steam's direct verification also enforces one-use nonces (OpenID 2.0 §11.3).
      // That is what stops an assertion from being used twice.
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(requestTimeout),
        })
        if (!response.ok) invalid()
        const lines = (await response.text()).split(/\r?\n/)
        if (!lines.includes(`ns:${namespace}`) || !lines.includes('is_valid:true') || lines.includes('is_valid:false')) invalid()
      } catch {
        invalid()
      }
      const steamid = match[1]!
      const profile = config.apiKey === undefined ? null : await fetchProfile(config.apiKey, steamid)
      const user: AuthUser = {
        id: steamid,
        name: steamid,
        email: null,
        emailVerified: null,
        avatar: null,
        raw: { steamid },
        ...profile,
      }
      return { user }
    },
  }
}

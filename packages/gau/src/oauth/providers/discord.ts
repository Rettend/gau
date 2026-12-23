import type { AuthUser, Built, InferredConfig, OAuth2Provider, OAuthProviderConfig } from '../index'
import { codeFlowProvider } from '../codeFlow'
import { fetchProfileJson, requireSubject } from '../utils'

const DISCORD_AUTH_URL = 'https://discord.com/api/v10/oauth2/authorize'
const DISCORD_TOKEN_URL = 'https://discord.com/api/v10/oauth2/token'
const DISCORD_USER_URL = 'https://discord.com/api/v10/users/@me'

interface DiscordUser {
  id: string
  username: string
  global_name?: string | null
  discriminator: string
  avatar: string | null
  email: string | null
  verified: boolean
  [key: string]: unknown
}

async function getUser({ accessToken }: { accessToken: string }): Promise<AuthUser> {
  const response = await fetch(DISCORD_USER_URL, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'User-Agent': 'gau',
    },
  })
  const data = await fetchProfileJson(response) as DiscordUser
  const id = requireSubject(data.id)
  return {
    id,
    name: data.global_name || data.username,
    email: data.email,
    emailVerified: data.verified,
    avatar: data.avatar ? `https://cdn.discordapp.com/avatars/${id}/${data.avatar}.png` : null,
    raw: data,
  }
}

export function Discord<const TId extends string = 'discord', const TLinkOnly extends boolean = false>(config: OAuthProviderConfig & InferredConfig<TId, TLinkOnly>): Built<OAuth2Provider<TId>, TLinkOnly>
export function Discord(config: OAuthProviderConfig): OAuth2Provider {
  return codeFlowProvider({
    ...config,
    id: config.id ?? 'discord',
    scopes: config.scopes ?? ['identify', 'email'],
    authorizationEndpoint: DISCORD_AUTH_URL,
    tokenEndpoint: DISCORD_TOKEN_URL,
    auth: { tokenEndpointAuthMethod: 'client_secret_post', clientSecret: config.clientSecret },
    refresh: {},
    readUser: getUser,
  })
}

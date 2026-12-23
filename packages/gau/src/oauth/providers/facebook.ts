import type { AuthUser, Built, InferredConfig, OAuth2Provider, OAuthProviderConfig } from '../index'
import { codeFlowProvider } from '../codeFlow'
import { fetchProfileJson, requireSubject } from '../utils'

const FB_GRAPH_ME_URL = 'https://graph.facebook.com/me'
const FB_AUTH_URL = 'https://www.facebook.com/dialog/oauth'
const FB_TOKEN_URL = 'https://graph.facebook.com/oauth/access_token'

interface FacebookUserResponse {
  id: string
  name?: string | null
  email?: string | null
  picture?: { data?: { url?: string | null } } | string | null
  [key: string]: unknown
}

async function getUser({ accessToken }: { accessToken: string }): Promise<AuthUser> {
  const searchParams = new URLSearchParams()
  searchParams.set('fields', ['id', 'name', 'picture', 'email'].join(','))

  const response = await fetch(`${FB_GRAPH_ME_URL}?${searchParams.toString()}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  })
  const data = await fetchProfileJson(response) as FacebookUserResponse
  const id = requireSubject(data.id)

  let avatar: string | null = null
  if (typeof data.picture === 'string')
    avatar = data.picture
  else if (data.picture && typeof data.picture === 'object' && 'data' in data.picture)
    avatar = data.picture.data?.url ?? null

  return {
    id,
    name: data.name ?? '',
    email: data.email ?? null,
    emailVerified: data.email ? false : null,
    avatar,
    raw: data,
  }
}

export function Facebook<const TId extends string = 'facebook', const TLinkOnly extends boolean = false>(config: OAuthProviderConfig & InferredConfig<TId, TLinkOnly>): Built<OAuth2Provider<TId>, TLinkOnly>
export function Facebook(config: OAuthProviderConfig): OAuth2Provider {
  return codeFlowProvider({
    ...config,
    id: config.id ?? 'facebook',
    scopes: config.scopes ?? ['email', 'public_profile'],
    authorizationEndpoint: FB_AUTH_URL,
    tokenEndpoint: FB_TOKEN_URL,
    auth: { tokenEndpointAuthMethod: 'client_secret_post', clientSecret: config.clientSecret },
    readUser: getUser,
  })
}

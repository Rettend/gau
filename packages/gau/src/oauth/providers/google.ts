import type { AuthUser, Built, InferredConfig, OAuth2Provider, OAuthProviderConfig } from '../index'
import { codeFlowProvider } from '../codeFlow'
import { fetchProfileJson, requireSubject } from '../utils'

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo'

interface GoogleUser {
  sub: string
  name: string
  email: string | null
  email_verified: boolean
  hd?: string
  picture: string | null
  [key: string]: unknown
}

async function getUser({ accessToken }: { accessToken: string }): Promise<AuthUser> {
  const response = await fetch(GOOGLE_USERINFO_URL, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'User-Agent': 'gau',
    },
  })
  const data = await fetchProfileJson(response) as GoogleUser
  // Google can vouch for current ownership of Gmail and hosted Workspace addresses only.
  const authoritative = typeof data.email === 'string' && data.email.trim().length > 0 &&
    (/^[^@\s]+@gmail\.com$/i.test(data.email) || (typeof data.hd === 'string' && data.hd.trim().length > 0))

  return {
    id: requireSubject(data.sub),
    name: data.name,
    email: data.email,
    emailVerified: data.email_verified === true && authoritative,
    avatar: data.picture,
    raw: data,
  }
}

export function Google<const TId extends string = 'google', const TLinkOnly extends boolean = false>(config: OAuthProviderConfig & InferredConfig<TId, TLinkOnly>): Built<OAuth2Provider<TId>, TLinkOnly>
export function Google(config: OAuthProviderConfig): OAuth2Provider {
  return codeFlowProvider({
    ...config,
    id: config.id ?? 'google',
    scopes: config.scopes ?? ['openid', 'email', 'profile'],
    authorizationEndpoint: GOOGLE_AUTH_URL,
    tokenEndpoint: GOOGLE_TOKEN_URL,
    auth: { tokenEndpointAuthMethod: 'client_secret_post', clientSecret: config.clientSecret },
    refresh: {},
    readUser: getUser,
  })
}

import type { AuthUser, Built, InferredConfig, OAuth2Provider, OAuthProviderConfig } from '../index'
import { codeFlowProvider } from '../codeFlow'
import { fetchProfileJson, requireSubject } from '../utils'

const GITHUB_AUTH_URL = 'https://github.com/login/oauth/authorize'
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const GITHUB_API_URL = 'https://api.github.com'

interface GitHubUser {
  id: number
  login: string
  avatar_url: string
  name: string
  email: string | null
  [key: string]: unknown
}

interface GitHubEmail {
  email: string
  primary: boolean
  verified: boolean
  visibility: 'public' | 'private' | null
}

async function getUser({ accessToken }: { accessToken: string }): Promise<AuthUser> {
  const response = await fetch(`${GITHUB_API_URL}/user`, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'User-Agent': 'gau',
      'Accept': 'application/vnd.github+json',
    },
  })
  const data = await fetchProfileJson(response) as GitHubUser
  const id = requireSubject(data.id, 'integer')

  let email: string | null = data.email
  let emailVerified = false

  const emailsResponse = await fetch(`${GITHUB_API_URL}/user/emails`, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'User-Agent': 'gau',
      'Accept': 'application/vnd.github+json',
    },
  })

  if (emailsResponse.ok) {
    const emails: GitHubEmail[] = await emailsResponse.json()
    const verifiedEmail = emails.find(e => e.primary === true && e.verified === true) ?? emails.find(e => e.verified === true)
    if (verifiedEmail) {
      email = verifiedEmail.email
      emailVerified = true
    }
  }

  return {
    id,
    name: data.name ?? data.login,
    email,
    emailVerified,
    avatar: data.avatar_url,
    raw: data,
  }
}

export function GitHub<const TId extends string = 'github', const TLinkOnly extends boolean = false>(config: OAuthProviderConfig & InferredConfig<TId, TLinkOnly>): Built<OAuth2Provider<TId>, TLinkOnly>
export function GitHub(config: OAuthProviderConfig): OAuth2Provider {
  return codeFlowProvider({
    ...config,
    id: config.id ?? 'github',
    scopes: config.scopes ?? ['read:user', 'user:email'],
    authorizationEndpoint: GITHUB_AUTH_URL,
    tokenEndpoint: GITHUB_TOKEN_URL,
    auth: { tokenEndpointAuthMethod: 'client_secret_post', clientSecret: config.clientSecret },
    readUser: getUser,
  })
}

import type { Auth } from './createAuth'
import { GauConfigError } from './errors'

export function parseBaseURL(value: string): string {
  const url = typeof value === 'string' && /^https?:\/\/[^/\s\\?#]+/i.test(value)
    && !/[\\\s?#]/.test(value) && URL.parse(value)
  if (!url || url.username || url.password || url.pathname.startsWith('//'))
    throw new GauConfigError('baseURL must be an absolute HTTP(S) URL without credentials, a query string, or a fragment.')
  return url.href.replace(/\/+$/, '')
}

/** The public URL that redirects are checked and built against. */
export function appURL(auth: Pick<Auth, 'baseURL'>, requestURL: string | URL): URL {
  return new URL(auth.baseURL ?? requestURL)
}

export function publicAuthURL(auth: Pick<Auth, 'basePath' | 'baseURL'>, route: string, requestURL: string | URL): URL {
  const base = auth.baseURL ?? new URL(requestURL).origin
  return new URL(`${base}${authPath(auth.basePath)}/${route}`)
}

function authPath(path: string): string {
  const normalized = path.replace(/^\/+|\/+$/g, '')
  return normalized ? `/${normalized}` : ''
}

/** Accept the public mount as well as the internal mount behind a prefix-stripping proxy. */
export function matchAuthPath(auth: Pick<Auth, 'basePath' | 'baseURL'>, pathname: string): string | undefined {
  const basePath = authPath(auth.basePath)
  const publicPath = auth.baseURL ? authPath(new URL(auth.baseURL).pathname) + basePath : basePath
  return [publicPath, basePath].find(path => pathname === path || pathname.startsWith(`${path}/`))
}

/** Whether a request comes from a form on one of gau's own pages. */
export function isPageForm(method: string, path: string): boolean {
  return method === 'POST' && (path === '/callback/email' || (/^\/link\/[^/]+$/.test(path) && path !== '/link/email'))
}

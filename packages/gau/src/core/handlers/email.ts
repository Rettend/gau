import type { EmailProvider } from '../../email'
import type { Auth } from '../createAuth'
import type { User } from '../types'
import type { VerificationRecord } from '../verification'
import { authInternals } from '../authInternals'
import { renderEmail } from '../../email'
import { randomCode, randomSecret, sha256 } from '../../email/crypto'
import { cookieName, cookiePolicy, Cookies, parseCookies, setSessionCookies } from '../cookies'
import { ErrorCodes, GauError } from '../errors'
import { json, redirect } from '../response'
import { assertCanChangeLogins } from '../plugins'
import { isEmailProvider } from '../providers'
import { appURL, publicAuthURL } from '../publicURL'
import { resolveRedirect, safeRedirect } from '../redirect'
import { htmlResponse, renderEmailConfirmation } from '../templates'
import { getSessionTokenFromRequest } from '../utils'
import { readBodyText } from './body'
import { applySignIn, normalizeEmail } from './signIn'
import { observeSignIn } from '../hooks'

interface Challenge {
  email: string
  purpose: 'signin' | 'link'
  userId?: string
  codeHash?: string
  linkHash?: string
  clientChallenge: string
  browserHash: string
  attempts: number
  used: boolean
  tokenSession: boolean
  redirectTo: string
}

const invalid = () => new GauError(ErrorCodes.EMAIL_VERIFICATION_INVALID)

function emailProvider(auth: Auth): EmailProvider {
  const provider = auth.providerMap.get('email')
  if (!provider || !isEmailProvider(provider)) throw new GauError(ErrorCodes.PROVIDER_NOT_FOUND)
  return provider
}

/** Retrying compare-and-set keeps attempts and redemption atomic across workers. */
async function change(
  auth: Auth,
  id: string,
  update: (record: VerificationRecord | null) => VerificationRecord,
): Promise<VerificationRecord> {
  const store = auth.adapter.verification
  for (let retry = 0; retry < 20; retry++) {
    const previous = await store.get(id)
    const next = update(previous)
    if (await store.set(next, previous?.version ?? null)) return next
  }
  throw new GauError(ErrorCodes.EMAIL_RATE_LIMITED)
}

async function limit(auth: Auth, id: string, maximum: number, window: number): Promise<void> {
  await change(auth, id, (record) => {
    const now = Date.now()
    const active = record && record.expiresAt > now
    const count = active ? Number(record.value) : 0
    if (count >= maximum) throw new GauError(ErrorCodes.EMAIL_RATE_LIMITED)
    return {
      id,
      value: String(count + 1),
      expiresAt: active ? record.expiresAt : now + window,
      version: (record?.version ?? -1) + 1,
    }
  })
}

/** One IPv6 connection usually has a whole /64, so its addresses count as one. */
function addressGroup(address: string): string {
  const host = address.includes(':') && URL.parse(`http://[${address.split('%', 1)[0]}]`)?.hostname.slice(1, -1)
  if (!host) return address
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(host)
  if (mapped)
    return mapped
      .slice(1)
      .flatMap((part) => [parseInt(part, 16) >> 8, parseInt(part, 16) & 255])
      .join('.')
  const [head = '', tail = ''] = host.split('::')
  const left = head.split(':').filter(Boolean)
  const right = tail.split(':').filter(Boolean)
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
  return `${groups.slice(0, 4).join(':')}::/64`
}

async function sessionUser(request: Request, auth: Auth): Promise<User> {
  const token = getSessionTokenFromRequest(request, auth).token
  const session = token ? await auth.validateSession(token) : null
  if (!session) throw new GauError(ErrorCodes.UNAUTHORIZED)
  assertCanChangeLogins(auth.plugins, session)
  return session.user
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const text = await readBodyText(request)
  try {
    const value = request.headers.get('content-type')?.includes('application/x-www-form-urlencoded')
      ? Object.fromEntries(new URLSearchParams(text))
      : JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid body')
    return value
  } catch {
    throw new GauError(ErrorCodes.INVALID_REQUEST)
  }
}

function validateRedirect(value: unknown, request: Request, auth: Auth): string {
  if (value === undefined) return '/'
  const destination = resolveRedirect(value, appURL(auth, request.url), auth)
  if (destination === null) throw new GauError(ErrorCodes.INVALID_REDIRECT_URL)
  return destination
}

async function start(
  request: Request,
  auth: Auth,
  provider: EmailProvider,
  body: Record<string, unknown>,
  purpose: Challenge['purpose'],
): Promise<Response> {
  if (!auth.baseURL && !auth.development)
    throw new GauError(ErrorCodes.INTERNAL_ERROR, 'Email authentication needs a configured baseURL.')
  if (
    typeof body.email !== 'string' ||
    body.email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim()) ||
    // Display-name and quoted forms could be delivered to a different address than the one stored.
    /[<>"(),;:[\]\\]/.test(body.email)
  )
    throw new GauError(ErrorCodes.INVALID_REQUEST, 'Enter a valid email address.')
  if (typeof body.clientChallenge !== 'string' || !/^[a-f0-9]{64}$/.test(body.clientChallenge))
    throw new GauError(ErrorCodes.INVALID_REQUEST)
  const email = normalizeEmail(body.email)!
  const user = purpose === 'link' ? await sessionUser(request, auth) : undefined
  if (!user && provider.linkOnly) throw new GauError(ErrorCodes.LINK_ONLY_PROVIDER)
  const redirectTo = validateRedirect(body.redirectTo, request, auth)
  const tokenSession = auth.session.strategy === 'token' || (auth.session.strategy === 'auto' && body.session === 'token')
  if (tokenSession && provider.config.mode === 'link')
    throw new GauError(ErrorCodes.INVALID_REQUEST, 'Token sessions require email codes. Use code or both mode.')

  const { hashVerification } = authInternals(auth)
  const limits = provider.config.rateLimit
  const limitId = async (key: string) => `limit:${await hashVerification(key)}`
  const totalId = await limitId('total')
  // Avoid creating per-address rows once exhausted, but only charge sends that pass the local limits.
  const total = limits?.total ? await auth.adapter.verification.get(totalId) : null
  if (total && total.expiresAt > Date.now() && Number(total.value) >= limits!.total!)
    throw new GauError(ErrorCodes.EMAIL_RATE_LIMITED)
  await auth.adapter.verification.deleteExpired(Date.now())
  const address = await limits?.getClientAddress?.(request)
  if (address) await limit(auth, await limitId(`ip:${addressGroup(address)}`), limits?.perIp ?? 20, 3600000)
  await limit(auth, await limitId(`cooldown:${email}`), 1, (limits?.resendAfter ?? 60) * 1000)
  await limit(auth, await limitId(`address:${email}`), limits?.perAddress ?? 5, 3600000)
  if (limits?.total) await limit(auth, totalId, limits.total, 3600000)

  const id = randomSecret()
  const browserSecret = randomSecret()
  const code = provider.config.mode !== 'link' ? randomCode() : undefined
  const linkToken = provider.config.mode !== 'code' && !tokenSession ? randomSecret() : undefined
  const expiresAt = Date.now() + provider.config.expiresIn * 1000
  const challenge: Challenge = {
    email,
    purpose,
    userId: user?.id,
    redirectTo,
    tokenSession,
    codeHash: code && (await hashVerification(`${id}:code:${code}`)),
    linkHash: linkToken && (await hashVerification(`${id}:link:${linkToken}`)),
    clientChallenge: body.clientChallenge,
    browserHash: await hashVerification(browserSecret),
    attempts: 0,
    used: false,
  }
  const record = { id, value: JSON.stringify(challenge), expiresAt, version: 0 }
  if (!(await auth.adapter.verification.set(record, null))) throw new GauError(ErrorCodes.INTERNAL_ERROR)
  const url = publicAuthURL(auth, 'callback/email', request.url)
  url.searchParams.set('challengeId', id)
  if (linkToken) url.searchParams.set('token', linkToken)
  try {
    const content = await (provider.config.render ?? renderEmail)({
      email,
      code,
      url: linkToken ? url.href : undefined,
      expiresAt: new Date(expiresAt),
      purpose,
    })
    await provider.config.send({ ...content, from: provider.config.from, to: email })
  } catch {
    await change(auth, id, (current) => ({
      ...current!,
      value: JSON.stringify({ ...challenge, used: true }),
      version: (current?.version ?? 0) + 1,
    }))
    throw new GauError(ErrorCodes.EMAIL_SEND_FAILED)
  }
  const cookies = new Cookies(parseCookies(request.headers.get('cookie')), cookiePolicy(auth))
  if (linkToken)
    cookies.set(cookieName(auth, `email-${id}`), browserSecret, {
      ...cookiePolicy(auth, 'flow'),
      maxAge: provider.config.expiresIn,
    })
  return json(
    { status: 'verification-required', challengeId: id, expiresAt, retryAfter: limits?.resendAfter ?? 60 },
    { headers: cookies.toHeaders() },
  )
}

async function readChallenge(auth: Auth, id: unknown): Promise<{ record: VerificationRecord; challenge: Challenge }> {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw invalid()
  const record = await auth.adapter.verification.get(id)
  if (!record || record.expiresAt <= Date.now()) throw invalid()
  const challenge = JSON.parse(record.value) as Challenge
  if (challenge.used) throw invalid()
  return { record, challenge }
}

export async function handleEmail(
  request: Request,
  auth: Auth,
  purpose: Challenge['purpose'] = 'signin',
  magicLink = false,
): Promise<Response> {
  const provider = emailProvider(auth)
  const body =
    request.method === 'GET' ? Object.fromEntries(new URL(request.url).searchParams) : await readBody(request)
  if (!magicLink && 'email' in body) {
    if ('challengeId' in body || 'code' in body) throw new GauError(ErrorCodes.INVALID_REQUEST)
    return start(request, auth, provider, body, purpose)
  }
  const { hashVerification, kit } = authInternals(auth)
  const { record, challenge } = await readChallenge(auth, body.challengeId)
  if (challenge.attempts >= provider.config.maxAttempts || (!magicLink && challenge.purpose !== purpose))
    throw invalid()
  const currentUser = challenge.purpose === 'link' ? await sessionUser(request, auth) : null
  if (currentUser && currentUser.id !== challenge.userId)
    throw new GauError(ErrorCodes.UNAUTHORIZED)
  if (challenge.purpose === 'signin' && provider.linkOnly) throw new GauError(ErrorCodes.LINK_ONLY_PROVIDER)
  const cookies = new Cookies(parseCookies(request.headers.get('cookie')), cookiePolicy(auth))
  let matches: boolean
  if (magicLink) {
    const browserSecret = cookies.get(cookieName(auth, `email-${record.id}`))
    if (!browserSecret || (await hashVerification(browserSecret)) !== challenge.browserHash)
      throw new GauError(ErrorCodes.EMAIL_BROWSER_MISMATCH)
    matches =
      typeof body.token === 'string' &&
      !!challenge.linkHash &&
      (await hashVerification(`${record.id}:link:${body.token}`)) === challenge.linkHash
  } else {
    if (
      typeof body.verifier !== 'string' ||
      body.verifier.length > 128 ||
      (await sha256(body.verifier)) !== challenge.clientChallenge
    )
      throw invalid()
    matches =
      typeof body.code === 'string' &&
      /^\d{6}$/.test(body.code) &&
      !!challenge.codeHash &&
      (await hashVerification(`${record.id}:code:${body.code}`)) === challenge.codeHash
  }
  if (request.method === 'GET') {
    if (!matches || record.expiresAt <= Date.now()) throw invalid()
    return htmlResponse(
      renderEmailConfirmation({
        email: challenge.email,
        linking: challenge.purpose === 'link',
        action: publicAuthURL(auth, 'callback/email', request.url).pathname,
        challengeId: record.id,
        token: String(body.token),
      }),
    )
  }
  const redeemed = await change(auth, record.id, (current) => {
    if (!current || current.expiresAt <= Date.now()) throw invalid()
    const latest = JSON.parse(current.value) as Challenge
    if (latest.used || latest.attempts >= provider.config.maxAttempts) throw invalid()
    return {
      ...current,
      version: current.version + 1,
      value: JSON.stringify({ ...latest, attempts: latest.attempts + 1, used: matches }),
    }
  })
  if (!matches || redeemed.expiresAt <= Date.now()) throw invalid()
  const { email } = challenge
  const result = await applySignIn(auth, {
    request, providerId: 'email', providerUser: { id: email, email, emailVerified: true, name: '', avatar: null, raw: {} },
    method: 'email', sessionUser: currentUser, accountType: 'email',
  })
  if (challenge.linkHash) cookies.delete(cookieName(auth, `email-${record.id}`), cookiePolicy(auth, 'flow'))
  if ('response' in result) return cookies.applyTo(result.response)
  if (auth.hooks.onSignIn) {
    await observeSignIn({
      request, auth, user: result.user, providerId: 'email', method: 'email', isLinking: challenge.purpose === 'link',
      isNewUser: result.created, cookies,
    })
  }
  const response = magicLink
    ? redirect(safeRedirect(challenge.redirectTo, appURL(auth, request.url), auth), 303)
    : json({ status: 'authenticated' })
  if (challenge.purpose === 'signin') {
    const session = await kit.mintSession(result.user)
    if (challenge.tokenSession) return cookies.applyTo(json({ status: 'authenticated', token: session.token }))
    setSessionCookies(auth, cookies, session)
  }
  return cookies.applyTo(response)
}

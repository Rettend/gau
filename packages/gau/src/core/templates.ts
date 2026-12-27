import type { RedirectPolicy } from './redirect'
import { safeRedirect } from './redirect'

const baseStyles = `
  body {
    font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji";
    background-color: #09090b;
    color: #fafafa;
    display: flex;
    justify-content: center;
    align-items: center;
    min-height: 100vh;
    box-sizing: border-box;
    padding: 1rem;
    overflow-wrap: anywhere;
    margin: 0;
    text-align: center;
  }
  .card {
    background-color: #18181b;
    border: 1px solid #27272a;
    border-radius: 0.75rem;
    position: relative;
    padding: 2rem;
    max-width: 320px;
  }
  h1 {
    font-size: 1.25rem;
    font-weight: 600;
    margin: 0 0 0.5rem;
  }
  p {
    margin: 0;
    color: #a1a1aa;
  }
  .error-code {
    font-family: ui-monospace, monospace;
    font-size: 0.75rem;
    color: #a1a1aa;
    margin-top: 0.5rem;
  }
  a {
    display: inline-block;
    margin: 0.25rem 0 -0.75rem;
    padding: 0.75rem;
    color: #d4d4d8;
    text-underline-offset: 0.2em;
  }
  a:hover {
    color: #fafafa;
  }
  .continue {
    position: absolute;
    top: 100%;
    left: 0;
    right: 0;
    margin: 0;
    animation: gau-show 1ms 2s backwards;
  }
  @keyframes gau-show {
    from { visibility: hidden; }
  }
`

interface PageOptions {
  title: string
  /** HTML inside the card. */
  body: string
  style?: string
  /** Sends the browser on with the navigation script and shows a link in case that fails. The URL must be safe. */
  navigation?: { url: string; autoClose: boolean }
}

function page({ title, body, style = '', navigation }: PageOptions): string {
  const url = navigation && escapeHtml(navigation.url)
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>${baseStyles}${style}</style>
  ${navigation ? `<script>${navigationScript}</script>` : ''}
</head>
<body${navigation ? ` data-redirect-url="${url}" data-auto-close="${navigation.autoClose === true}"` : ''}>
  <main class="card">${body}${
    navigation
      ? `
    <a href="${url}" class="continue">Continue</a>`
      : ''
  }</main>
</body>
</html>`
}

export interface ErrorPageOptions {
  /** Error title (default: "Could not complete the request") */
  title?: string
  /** Error message to display */
  message: string
  /** Error code to display */
  code?: string
  /** Destination of the "Go back" link */
  redirectUrl?: string
}

export function renderErrorPage(options: ErrorPageOptions, requestUrl?: string | URL, policy?: RedirectPolicy): string {
  const { title = 'Could not complete the request', message, code, redirectUrl: requestedRedirect } = options
  const redirectUrl = requestedRedirect === undefined ? undefined : safeRedirect(requestedRedirect, requestUrl, policy)
  return page({
    title,
    body: `
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    ${code ? `<p class="error-code">${escapeHtml(code)}</p>` : ''}
    ${redirectUrl ? `<a href="${escapeHtml(redirectUrl)}">Go back</a>` : ''}`,
  })
}

export interface RedirectPageOptions {
  /** Whether authentication completed or was cancelled (default: "success"). */
  outcome?: 'success' | 'cancelled'
  /** Custom page title. */
  title?: string
  /** Custom message. */
  message?: string
  /** Destination (default: "/"). */
  redirectUrl?: string
  /** Attempt to close the window after redirect (for OAuth popups) */
  autoClose?: boolean
}

export function renderRedirectPage(options: RedirectPageOptions = {}, requestUrl?: string | URL, policy?: RedirectPolicy): string {
  const {
    outcome = 'success',
    title = outcome === 'success' ? 'Signed in' : 'Sign-in cancelled',
    message = outcome === 'success' ? 'Taking you back to the app...' : 'Redirecting you back to the app...',
    redirectUrl = '/',
    autoClose = true,
  } = options

  return page({
    title,
    navigation: { url: safeRedirect(redirectUrl, requestUrl, policy), autoClose },
    body: `
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>`,
  })
}

export function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // same-origin, not no-referrer: forms on these pages must post their real Origin to pass the origin check,
      // and other sites, including providers, still get no referrer.
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': htmlCsp,
    },
  })
}

// The hash covers the static navigation script below, never page-specific data.
const htmlCsp =
  "default-src 'none'; script-src 'sha256-YkAUJJbJfw24bM+wh+SnnkCulFIj7ZTjbPxz+tALgKI='; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

export function renderEmailConfirmation(options: {
  email: string
  linking: boolean
  action: string
  challengeId: string
  token: string
}): string {
  return page({
    title: options.linking ? 'Confirm email' : 'Confirm sign-in',
    style:
      'button { margin-top: 1.5rem; padding: .75rem 1.5rem; border: 0; border-radius: .5rem; background: #fafafa; color: #09090b; font: inherit; cursor: pointer; }',
    body: `
    <h1>${options.linking ? 'Link your email' : 'Continue signing in'}</h1>
    <p>${escapeHtml(options.email)}</p>
    <form method="post" action="${escapeHtml(options.action)}">
      <input type="hidden" name="challengeId" value="${escapeHtml(options.challengeId)}">
      <input type="hidden" name="token" value="${escapeHtml(options.token)}">
      <button type="submit">${options.linking ? 'Link email' : 'Sign in'}</button>
    </form>`,
  })
}

export interface LinkConfirmationOptions {
  provider: string
  account: { id: string, name?: string | null, email?: string | null, emailVerified?: boolean | null }
  /** Where the buttons post to. */
  action: string
  linkCode: string
}

/** Asks the person at the browser to confirm which account a provider will be linked to. */
export function renderLinkConfirmation(options: LinkConfirmationOptions): string {
  const { provider, account } = options
  const name = account.name?.trim()
  const email = account.email?.trim()
  // The email, or the user ID without one, is the identifier. The display name is chosen by the account's
  // owner, so it is always its own labelled line and never part of the identifier.
  const identifier = email
    ? `<bdi>${escapeHtml(email)}</bdi>${account.emailVerified === true ? '' : ' (not verified)'}`
    : escapeHtml(`User ID: ${account.id}`)
  return page({
    title: `Link ${provider}`,
    style: `.account { color: #fafafa; margin-top: 0.75rem; }
  .hint { font-size: 0.875rem; margin-top: 0.75rem; }
  .actions { display: flex; gap: 0.5rem; justify-content: center; margin-top: 1.5rem; }
  button { padding: 0.625rem 1.25rem; border: 1px solid #71717a; border-radius: 0.5rem; background: transparent; color: #fafafa; font: inherit; cursor: pointer; }
  button.primary { background: #fafafa; border-color: #fafafa; color: #09090b; animation: gau-arm 0.5s step-end; }
  .name { font-size: 0.875rem; margin-top: 0.25rem; }
  @keyframes gau-arm { from { pointer-events: none; opacity: 0.6; } }`,
    body: `
    <h1>Link ${escapeHtml(provider)}?</h1>
    <p>Your ${escapeHtml(provider)} account will be linked to this account:</p>
    <p class="account">${identifier}</p>
    ${name ? `<p class="name">${escapeHtml(`Name: ${name}`)}</p>` : ''}
    <p class="hint">Only continue if you started this and the account above is yours. If someone sent you this link, cancel.</p>
    <form method="post" action="${escapeHtml(options.action)}">
      <input type="hidden" name="link_code" value="${escapeHtml(options.linkCode)}">
      <div class="actions">
        <button type="submit" name="action" value="cancel">Cancel</button>
        <button type="submit" name="action" value="continue" class="primary">Link account</button>
      </div>
    </form>`,
  })
}

export interface NavigationPageOptions {
  title: string
  message: string
  /** Destination. The caller must already trust it; it is not checked against the redirect policy. */
  url: string
}

/** Sends the browser on with a script, because a form redirect to another origin can break a form-action policy. */
export function renderNavigationPage(options: NavigationPageOptions): string {
  return page({
    title: options.title,
    navigation: { url: options.url, autoClose: false },
    body: `
    <h1>${escapeHtml(options.title)}</h1>
    <p>${escapeHtml(options.message)}</p>`,
  })
}

/** Replaces the redirect that answers a form post, because browsers can apply the page's `form-action` to it too. */
export function continueWithPage(response: Response, options: Omit<NavigationPageOptions, 'url'>): Response {
  const url = response.headers.get('Location')
  if (!url) return response
  const page = htmlResponse(renderNavigationPage({ ...options, url }))
  for (const cookie of response.headers.getSetCookie()) page.headers.append('Set-Cookie', cookie)
  return page
}

const navigationScript = `
    function closeAfterNavigation(url) {
        let closeScheduled = false;
        const closeWindow = function() {
          window.close();
        };
        const scheduleClose = function(delay) {
          if (closeScheduled)
            return;
          closeScheduled = true;
          setTimeout(closeWindow, delay);
        };

        let protocol = '';
        try {
          protocol = new URL(url, window.location.href).protocol;
        }
        catch {}

        const isWebProtocol = protocol === 'http:' || protocol === 'https:';
        if (isWebProtocol) {
          scheduleClose(500);
          return;
        }

        const closeAfterHandoff = function() {
          if (document.visibilityState === 'hidden')
            scheduleClose(200);
        };
        const closeAfterBlurFallback = function() {
          setTimeout(function() {
            if (closeScheduled)
              return;
            if (typeof document.hasFocus === 'function' && !document.hasFocus())
              scheduleClose(200);
          }, 700);
        };
        const closeAfterInitialDelay = function() {
          setTimeout(function() {
            if (closeScheduled)
              return;
            if (typeof document.hasFocus === 'function' && !document.hasFocus())
              scheduleClose(0);
          }, 500);
        };

        document.addEventListener('visibilitychange', closeAfterHandoff);
        window.addEventListener('pagehide', function() {
          scheduleClose(0);
        }, { once: true });
        window.addEventListener('blur', closeAfterBlurFallback, { once: true });
        closeAfterInitialDelay();
    }

    window.addEventListener('load', function() {
      const { redirectUrl: url, autoClose } = document.body.dataset;
      if (autoClose === 'true')
        closeAfterNavigation(url);
      window.location.href = url;
    });
  `

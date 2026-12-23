import { describe, expect, it } from 'vite-plus/test'
import { renderErrorPage, renderRedirectPage } from '../../src/core/templates'
import { readPageLink, readPageRedirect } from '../handler'

const policy = { redirectSchemes: ['gau:'] }

describe('templates', () => {
  describe('renderRedirectPage', () => {
    it('uses handoff-based auto close for custom-scheme redirects', () => {
      const html = renderRedirectPage({ redirectUrl: 'gau://oauth/callback?code=abc' }, undefined, policy)
      expect(readPageRedirect(html)).toBe('gau://oauth/callback?code=abc')

      expect(html).toContain(`protocol === 'http:' || protocol === 'https:'`)
      expect(html).toContain(`document.addEventListener('visibilitychange', closeAfterHandoff);`)
      expect(html).toContain(`window.addEventListener('pagehide', function() {`)
      expect(html).toContain(`window.addEventListener('blur', closeAfterBlurFallback, { once: true });`)
      expect(html).toContain(`closeAfterInitialDelay();`)
      expect(html).toContain(`if (typeof document.hasFocus === 'function' && !document.hasFocus())`)
      expect(html).toContain(`scheduleClose(500);`)

      const listenerIndex = html.indexOf(`document.addEventListener('visibilitychange', closeAfterHandoff);`)
      const redirectIndex = html.indexOf('window.location.href = url;')
      expect(listenerIndex).toBeGreaterThan(-1)
      expect(redirectIndex).toBeGreaterThan(listenerIndex)
    })

    it('omits auto-close behavior when disabled', () => {
      const html = renderRedirectPage({
        redirectUrl: 'gau://oauth/callback?code=abc',
        autoClose: false,
      }, undefined, policy)

      expect(html).toContain('data-auto-close="false"')
      expect(html).toContain("if (autoClose === 'true')\n        closeAfterNavigation(url);")
      expect(html).toContain('window.location.href = url;')
    })
  })

  describe('renderErrorPage', () => {
    it('stays open and links back to a safe URL', () => {
      const render = (redirectUrl: string) => renderErrorPage({ message: 'Error', redirectUrl }, undefined, policy)
      const html = render('gau://oauth/callback')
      expect(readPageLink(html)).toBe('gau://oauth/callback')
      expect(html).not.toContain('<script')
      expect(html).not.toContain('data-redirect-url')
      expect(readPageLink(render('data:text/html,example'))).toBe('/')
      expect(readPageLink(render('/?x="><script>'))).toBe('/?x=%22%3E%3Cscript%3E')
    })
  })

  describe('cancelled redirects', () => {
    it('uses the same close strategy as success page', () => {
      const html = renderRedirectPage({ outcome: 'cancelled', redirectUrl: 'gau://oauth/callback' }, undefined, policy)

      expect(readPageRedirect(html)).toBe('gau://oauth/callback')
      expect(html).toContain(`window.addEventListener('blur', closeAfterBlurFallback, { once: true });`)
    })
  })

  it.each([
    (redirectUrl: string) => renderRedirectPage({ redirectUrl }),
    (redirectUrl: string) => renderRedirectPage({ outcome: 'cancelled', redirectUrl }),
  ])('keeps redirect data out of inline script on every page', (render) => {
    const payload = '/?x=</script><!--"&y=ok'
    const unsafeWhitespace = `${payload}\u2028\u2029`
    const html = render(payload)
    const script = (page: string) => page.match(/<script>([\s\S]*?)<\/script>/i)?.[1]
    expect(script(html)).toBeTruthy()
    expect(script(html)).toBe(script(render('/')))
    expect(html.match(/<\/script/gi)).toHaveLength(1)
    expect(readPageRedirect(html)).toBe('/?x=%3C/script%3E%3C!--%22&y=ok')
    expect(readPageLink(html)).toBe(readPageRedirect(html))
    expect(readPageRedirect(render(unsafeWhitespace))).toBe('/')
    expect(render(unsafeWhitespace)).not.toMatch(/[\u2028\u2029]/)
    expect(readPageRedirect(render('data:text/html,example'))).toBe('/')
    expect(readPageLink(render('data:text/html,example'))).toBe('/')
  })
})

import type { JSX } from '@solidjs/web'
import type { Accessor } from 'solid-js'
import type { ClientSessionOf } from '../../../core/types'
import { useNavigate } from '@solidjs/router'
import { Show } from 'solid-js'
import { useAuth } from '../index'
import { onClientReady } from '../onClientReady'

export function Protected<const TAuth = unknown>(
  page: (session: Accessor<ClientSessionOf<TAuth>>) => JSX.Element,
  fallbackOrRedirect?: (() => JSX.Element) | string,
): () => JSX.Element {
  return () => {
    const auth = useAuth<TAuth>()
    const navigate = useNavigate()

    const isRedirectMode = typeof fallbackOrRedirect === 'string' || fallbackOrRedirect === undefined
    const redirectTo = isRedirectMode ? (fallbackOrRedirect ?? '/') : undefined
    const Fallback = !isRedirectMode ? (fallbackOrRedirect as () => JSX.Element) : undefined

    const Redirect = () => {
      onClientReady(() => {
        if (redirectTo) navigate(redirectTo, { replace: true })
      })
      return null
    }

    return (
      <Show when={!auth.isLoading()} fallback={null}>
        <Show when={auth.session().user} fallback={isRedirectMode ? <Redirect /> : Fallback ? <Fallback /> : null}>
          {page(auth.session)}
        </Show>
      </Show>
    )
  }
}

import { isServer } from '@solidjs/web'
import { onSettled } from 'solid-js'

export function onClientReady(fn: () => void | (() => void)) {
  if (!isServer) onSettled(fn)
}

import type { ClientSessionOf } from '@rttnd/gau'
import { query } from '@solidjs/router'
import { getRequestEvent } from '@solidjs/web'
import { auth, type Auth } from './auth'

export const getSession = query(async (): Promise<ClientSessionOf<Auth>> => {
  'use server'
  const event = getRequestEvent()
  if (!event)
    throw new Error('Missing request event')
  return event.locals.getSession()
}, 'session')

export const getLastUsedProvider = query(async () => {
  'use server'
  const event = getRequestEvent()
  if (!event)
    throw new Error('Missing request event')
  return auth.getLastUsedProvider(event.request)
}, 'lastUsedProvider')

import { serverEnv } from '$lib/env/server'
import { createAuth } from '@rttnd/gau'
import { DrizzleAdapter } from '@rttnd/gau/adapters/drizzle'
import { GitHub, Google, Microsoft } from '@rttnd/gau/oauth'
import { lastUsedProvider } from '@rttnd/gau/plugins/lastUsedProvider'
import { SvelteKitAuth } from '@rttnd/gau/sveltekit'
import { db } from './db'
import { Accounts, Users, Verification } from './db/schema'

export const auth = createAuth({
  adapter: DrizzleAdapter(db, { users: Users, accounts: Accounts, verification: Verification }),
  providers: [
    GitHub({
      clientId: serverEnv.AUTH_GITHUB_ID!,
      clientSecret: serverEnv.AUTH_GITHUB_SECRET!,
    }),
    Google({
      clientId: serverEnv.AUTH_GOOGLE_ID!,
      clientSecret: serverEnv.AUTH_GOOGLE_SECRET!,
    }),
    Microsoft({
      clientId: serverEnv.AUTH_MICROSOFT_ID!,
      clientSecret: serverEnv.AUTH_MICROSOFT_SECRET!,
    }),
  ],
  jwt: {
    secret: serverEnv.AUTH_SECRET,
  },
  errorRedirect: '/auth/error',
  redirectSchemes: ['gau:'],
  trustedOrigins: ['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost'],
  plugins: [lastUsedProvider()],
})

export const gau = SvelteKitAuth(auth)

export type Auth = typeof auth

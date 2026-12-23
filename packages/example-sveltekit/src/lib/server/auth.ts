import * as env from '$env/static/private'
import { createAuth } from '@rttnd/gau'
import { DrizzleAdapter } from '@rttnd/gau/adapters/drizzle'
import { Discord, Facebook, GitHub, Google, Microsoft } from '@rttnd/gau/oauth'
import { impersonation } from '@rttnd/gau/plugins/impersonation'
import { lastUsedProvider } from '@rttnd/gau/plugins/lastUsedProvider'
import { roles } from '@rttnd/gau/plugins/roles'
import { SvelteKitAuth } from '@rttnd/gau/sveltekit'
import { db } from './db'
import { Accounts, Users, Verification } from './db/schema'

export const auth = createAuth({
  adapter: DrizzleAdapter(db, { users: Users, accounts: Accounts, verification: Verification }),
  providers: [
    GitHub({
      clientId: env.AUTH_GITHUB_ID,
      clientSecret: env.AUTH_GITHUB_SECRET,
    }),
    Google({
      clientId: env.AUTH_GOOGLE_ID,
      clientSecret: env.AUTH_GOOGLE_SECRET,
    }),
    Microsoft({
      clientId: env.AUTH_MICROSOFT_ID,
      clientSecret: env.AUTH_MICROSOFT_SECRET,
    }),
    Facebook({
      clientId: env.AUTH_FACEBOOK_ID,
      clientSecret: env.AUTH_FACEBOOK_SECRET,
    }),
    Discord({
      clientId: env.AUTH_DISCORD_ID,
      clientSecret: env.AUTH_DISCORD_SECRET,
    }),
  ],
  jwt: {
    secret: env.AUTH_SECRET,
  },
  errorRedirect: '/auth/error',
  plugins: [
    roles(),
    impersonation({
      onImpersonate: ({ adminUserId, targetUserId, reason }) => {
        console.log(`[IMPERSONATION] ${adminUserId} → ${targetUserId} (reason: ${reason ?? 'none'})`)
      },
    }),
    lastUsedProvider(),
  ],
})

export const gau = SvelteKitAuth(auth)

export type Auth = typeof auth

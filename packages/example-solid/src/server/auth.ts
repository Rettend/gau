import { createAuth } from '@rttnd/gau'
import { DrizzleAdapter } from '@rttnd/gau/adapters/drizzle'
import { Email } from '@rttnd/gau/email'
import { Resend } from '@rttnd/gau/email/resend'
import { GitHub, Google, Microsoft } from '@rttnd/gau/oauth'
import { impersonation } from '@rttnd/gau/plugins/impersonation'
import { lastUsedProvider } from '@rttnd/gau/plugins/lastUsedProvider'
import { roles } from '@rttnd/gau/plugins/roles'
import { SolidAuth } from '@rttnd/gau/solid'
import { serverEnv } from '~/env/server'
import { db } from './db'
import { Accounts, Users, Verification } from './db/schema'

export const auth = createAuth({
  adapter: DrizzleAdapter(db, { users: Users, accounts: Accounts, verification: Verification }),
  providers: [
    Email({
      mode: 'both',
      from: serverEnv.EMAIL_FROM,
      send: Resend({ apiKey: serverEnv.RESEND_TOKEN }),
      rateLimit: { total: 100 },
    }),
    GitHub({
      clientId: serverEnv.AUTH_GITHUB_ID,
      clientSecret: serverEnv.AUTH_GITHUB_SECRET,
    }),
    Google({
      clientId: serverEnv.AUTH_GOOGLE_ID,
      clientSecret: serverEnv.AUTH_GOOGLE_SECRET,
    }),
    Microsoft({
      clientId: serverEnv.AUTH_MICROSOFT_ID,
      clientSecret: serverEnv.AUTH_MICROSOFT_SECRET,
    }),
  ],
  jwt: {
    secret: serverEnv.AUTH_SECRET,
  },
  errorRedirect: '/auth/error',
  // Email links are built from baseURL. In development they fall back to the request URL.
  baseURL: serverEnv.AUTH_BASE_URL,
  plugins: [roles(), impersonation(), lastUsedProvider()],
})

export const gau = SolidAuth(auth)

export type Auth = typeof auth

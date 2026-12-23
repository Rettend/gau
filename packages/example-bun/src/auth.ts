import process from 'node:process'
import { MemoryAdapter } from '@rttnd/gau/adapters/memory'
import { createAuth, createWebAuth } from '@rttnd/gau'
import { GitHub, Google } from '@rttnd/gau/oauth'
import { lastUsedProvider } from '@rttnd/gau/plugins/lastUsedProvider'

const auth = createAuth({
  adapter: MemoryAdapter(),
  providers: [
    GitHub({
      clientId: process.env.AUTH_GITHUB_ID!,
      clientSecret: process.env.AUTH_GITHUB_SECRET!,
    }),
    Google({
      clientId: process.env.AUTH_GOOGLE_ID!,
      clientSecret: process.env.AUTH_GOOGLE_SECRET!,
    }),
  ],
  jwt: {
    secret: process.env.AUTH_SECRET!,
  },
  plugins: [lastUsedProvider()],
  errorRedirect: '/auth/error',
})

export const gau = createWebAuth(auth)

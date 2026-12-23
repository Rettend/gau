import { createAuth } from '../../src'
import { MemoryAdapter } from '../../src/adapters'
import { createAuthClient } from '../../src/client/vanilla'
import { Email } from '../../src/email'
import { GitHub, Steam } from '../../src/oauth'
import { signInWithTauri } from '../../src/runtimes/tauri/flows'

export async function linkOnlyProviderTypes() {
  const auth = createAuth({
    adapter: MemoryAdapter(),
    providers: [
      GitHub({ clientId: 'id', clientSecret: 'secret' }),
      Steam({ linkOnly: true }),
      Email({ from: 'test@example.com', linkOnly: true, send: async () => {} }),
    ],
    jwt: { secret: 'test-auth-secret-at-least-32-bytes' },
  })
  const client = createAuthClient<typeof auth>({ baseUrl: '/api/auth' })
  await client.signIn('github')
  await client.linkAccount('steam')
  await client.linkAccount('email', { email: 'user@example.com' })
  // @ts-expect-error Steam only supports linking on this server.
  await client.signIn('steam')
  // @ts-expect-error The email overload must honor linkOnly too.
  await client.signIn('email', { email: 'user@example.com' })
  // @ts-expect-error Native sign-in uses the same restricted set.
  await signInWithTauri<typeof auth>('steam', '/api/auth', 'app')
}

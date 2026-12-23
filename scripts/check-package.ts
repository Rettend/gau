import { cp, mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { $ } from 'bun'

const library = resolve(import.meta.dir, '../packages/gau')
const root = await mkdtemp(resolve(tmpdir(), 'gau-consumer-'))
const modules = resolve(root, 'node_modules')
const gau = resolve(modules, '@rttnd/gau')

try {
  const tarball = resolve(root, 'gau.tgz')
  await $`bun pm pack --quiet --filename ${tarball}`.cwd(library).quiet()
  await new Bun.Archive(await Bun.file(tarball).bytes()).extract(root)
  await mkdir(dirname(gau), { recursive: true })
  await rename(resolve(root, 'package'), gau)

  // Only expose the installed runtime dependencies and the peers used by this consumer.
  const manifest = await Bun.file(resolve(gau, 'package.json')).json()
  const peers = [
    'svelte',
    'solid-js',
    '@solidjs/web',
    '@solidjs/router',
    '@types/node',
    '@types/nodemailer',
    'nodemailer',
  ]
  for (const name of [...Object.keys(manifest.dependencies), ...peers]) {
    const link = resolve(modules, name)
    await mkdir(dirname(link), { recursive: true })
    await symlink(await realpath(resolve(library, 'node_modules', name)), link, 'junction')
  }

  // A copy can't reach the database drivers installed in this repository.
  await cp(await realpath(resolve(library, 'node_modules/drizzle-orm')), resolve(modules, 'drizzle-orm'), {
    recursive: true,
  })
  const adapters = resolve(root, 'adapters.mts')
  await Bun.write(
    adapters,
    `
    import '@rttnd/gau/adapters/drizzle'
    import '@rttnd/gau/adapters/drizzle/pg'
    import '@rttnd/gau/adapters/drizzle/sqlite'
  `,
  )
  await $`bun ${adapters}`.quiet()

  const browser = resolve(root, 'browser.mts')
  await Bun.write(
    browser,
    `
    export { createAuthClient } from '@rttnd/gau/client/vanilla'
    export { createMarkoAuth } from '@rttnd/gau/client/marko'
    export { AuthProvider } from '@rttnd/gau/client/solid'
    export { Protected } from '@rttnd/gau/client/solid/Protected'
    export { createSvelteAuth } from '@rttnd/gau/client/svelte'
  `,
  )
  await Bun.build({
    entrypoints: [browser],
    target: 'browser',
    conditions: ['solid', 'browser'],
    jsx: { runtime: 'classic' },
  })

  const server = resolve(root, 'server.mts')
  await Bun.write(
    server,
    `
    import { createAuth } from '@rttnd/gau'
    import { MemoryAdapter } from '@rttnd/gau/adapters/memory'
    import { MarkoRunAuth } from '@rttnd/gau/marko-run'
    import { GitHub } from '@rttnd/gau/oauth'

    export type { GauSession } from '@rttnd/gau'
    export const gau = MarkoRunAuth(createAuth({
      adapter: MemoryAdapter(),
      providers: [GitHub({ clientId: 'id', clientSecret: 'secret' })],
    }))
    export async function page(request: Request) {
      const session = await gau.getSession(request)
      return session.user ? { session } : null
    }
    export async function server(request: Request) {
      const session = await gau.getServerSession(request)
      return session ? { session } : null
    }
    export { SMTP } from '@rttnd/gau/email/smtp'
    export { isTauri } from '@rttnd/gau/runtimes/tauri'
    export { default as AuthProvider } from '@rttnd/gau/client/svelte/AuthProvider.svelte'
    export { default as Protected } from '@rttnd/gau/client/svelte/Protected.svelte'
  `,
  )
  const types = resolve(modules, '@types')
  await $`bun run tsgo --declaration --emitDeclarationOnly --strict --module NodeNext --target ESNext --skipLibCheck false --typeRoots ${types} ${browser} ${server}`
} finally {
  await rm(root, { recursive: true, force: true })
}

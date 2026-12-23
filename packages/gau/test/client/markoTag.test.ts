import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { expect, it } from 'vite-plus/test'
import * as client from '../../src/client/marko'
import { lastUsedProviderClient } from '../../src/plugins/lastUsedProvider/client'
import { signedIn } from './sessions'

const require = createRequire(import.meta.url)
const { compileSync } = createRequire(require.resolve('marko/package.json'))('@marko/compiler')
const authTag = resolve(import.meta.dirname, '../../src/client/marko/Auth.marko')

function load(file: string, source: string, modules: Record<string, unknown>) {
  const translator = require('marko/translator')
  const { code } = compileSync(source, file, { translator, output: 'html', modules: 'cjs', stripTypes: true, optimize: false })
  const module = { exports: {} as any }
  new Function('require', 'module', 'exports', code)((id: string) => modules[id] ?? require(id), module, module.exports)
  return module.exports
}

it('renders the Auth tag on the server with plugins and a token store', async () => {
  const tag = load(authTag, readFileSync(authTag, 'utf8'), { '@rttnd/gau/client/marko': client })
  const page = load(resolve(dirname(authTag), 'page.marko'), `
import GauAuth from "./Auth.marko";
import { lastUsedProviderClient, store } from "app";
<GauAuth/auth
  session=input.session
  tokenStore=() => store
  plugins() { return { lastUsedProvider: lastUsedProviderClient() }; }
/>
<p>\${auth.session.user?.id}</p>
<button onClick() { auth.signOut(); }>Sign out</button>
`, { './Auth.marko': tag, app: { lastUsedProviderClient, store: { getItem: () => null, setItem() {}, removeItem() {} } } })

  const session = signedIn('alice')
  expect(await page.default.render({ session })).toContain(session.user!.id)
})
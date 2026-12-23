import { resolve } from 'node:path'
import cargo from '../Cargo.toml'
import manifest from '../package.json'

if (manifest.version !== cargo.package.version) {
  throw new Error(`package.json version ${manifest.version} must match Cargo.toml version ${cargo.package.version}.`)
}

const entry = manifest.exports['.']
for (const path of [entry.import, entry.types]) {
  const file = Bun.file(resolve(import.meta.dir, '..', path))
  if (!(await file.exists()) || !file.size) throw new Error(`Missing or empty package entry: ${path}`)
}

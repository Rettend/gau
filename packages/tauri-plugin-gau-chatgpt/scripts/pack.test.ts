import { expect, test } from 'bun:test'
import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import cargo from '../Cargo.toml'

test('the npm tarball includes the bindings and declarations for this crate version', async () => {
  const cwd = resolve(import.meta.dir, '..')
  const path = resolve(cwd, `pack-${crypto.randomUUID()}.tgz`)
  try {
    const result = Bun.spawnSync([process.execPath, 'pm', 'pack', '--filename', path], { cwd })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    const files = await new Bun.Archive(await Bun.file(path).arrayBuffer()).files()
    const manifest = await files.get('package/package.json')!.json()
    expect(manifest.version).toBe(cargo.package.version)
    for (const entry of ['package/dist/index.js', 'package/dist/index.d.ts']) {
      expect(files.get(entry)?.size, entry).toBeGreaterThan(0)
    }
  } finally {
    await rm(path, { force: true })
  }
}, 60_000)

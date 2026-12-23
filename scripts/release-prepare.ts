import { resolve } from 'node:path'
import { npmRegistry, readReleaseVersion, runCommand, type RunCommand } from './release-shared'

export async function syncBunLock(root = process.cwd(), run: RunCommand = runCommand): Promise<void> {
  const version = await readReleaseVersion(root)
  const lock = Bun.file(resolve(root, 'bun.lock'))
  const expectedLock = Bun.JSONC.parse(await lock.text()) as {
    workspaces?: Record<string, { name?: string; version?: string }>
  }
  if (expectedLock.workspaces?.['packages/gau']?.name !== '@rttnd/gau') {
    throw new Error('bun.lock does not contain the Gau workspace.')
  }
  expectedLock.workspaces['packages/gau'].version = version
  // Offline resolution preserves dependency versions and runs no lifecycle scripts.
  await run(['bun', 'install', '--lockfile-only', '--ignore-scripts', '--offline'], root)
  if (!Bun.deepEquals(expectedLock, Bun.JSONC.parse(await lock.text()))) {
    throw new Error('Release preparation changed unrelated Bun dependencies. Inspect bun.lock before retrying.')
  }
}

export async function prepareRelease(): Promise<void> {
  await syncBunLock()
  await runCommand(['bun', 'run', 'test:release'])
  await runCommand(['bun', 'run', 'check'])
  await runCommand(['bun', 'run', 'check:test'])
  await runCommand(['bun', 'run', 'test', '--coverage=false'])
  await runCommand(['bun', 'run', 'test:pg', '--coverage=false'])
  await runCommand(['bun', 'run', 'build'])
  await runCommand(['bun', 'publish', '--dry-run', '--cwd', 'packages/gau', '--registry', npmRegistry])
}

if (import.meta.main) await prepareRelease()
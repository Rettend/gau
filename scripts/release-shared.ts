import { resolve } from 'node:path'

export const npmManifest = 'packages/gau/package.json'
export const npmName = '@rttnd/gau'
export const npmRegistry = 'https://registry.npmjs.org'
const repository = 'https://github.com/rettend/gau'

export type RunCommand = (args: string[], cwd?: string) => Promise<void>

export const runCommand: RunCommand = async (args, cwd = process.cwd()) => {
  console.log(`$ ${args.join(' ')}`)
  const child = Bun.spawn(args, { cwd, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
  const code = await child.exited
  if (code !== 0) throw new Error(`${args[0]} failed with exit code ${code}.`)
}

export function assertVersion(version: unknown): asserts version is string {
  if (
    typeof version !== 'string' ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][\da-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][\da-zA-Z-]*))*)?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.test(
      version,
    )
  ) {
    throw new Error('The release version must be a semantic version.')
  }
}

export async function readReleaseVersion(root = process.cwd()): Promise<string> {
  const manifest = await Bun.file(resolve(root, npmManifest)).json()
  if (manifest.name !== npmName) throw new Error(`Expected npm package ${npmName}.`)
  assertVersion(manifest.version)
  return manifest.version
}

function matchesRepository(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value
      .toLowerCase()
      .replace(/^git\+/, '')
      .replace(/\.git$/, '')
      .replace(/\/$/, '') === repository
  )
}

export type RegistryFetch = (url: string, options: RequestInit) => Promise<Response>

export async function isPublished(version: string, request: RegistryFetch = fetch): Promise<boolean> {
  assertVersion(version)
  const response = await request(`${npmRegistry}/${encodeURIComponent(npmName)}/${encodeURIComponent(version)}`, {
    headers: { Accept: 'application/json', 'User-Agent': 'gau-release (https://github.com/Rettend/gau)' },
    signal: AbortSignal.timeout(30000),
    redirect: 'error',
  })
  if (response.status === 404) return false
  if (!response.ok) throw new Error(`npm version lookup failed with HTTP ${response.status}.`)
  const data = await response.json()
  if (
    data.name !== npmName ||
    data.version !== version ||
    !matchesRepository(data.repository?.url) ||
    !Array.isArray(data.maintainers) ||
    !data.maintainers.some((owner: { name?: string }) => owner.name === 'rettend1')
  )
    throw new Error('Published npm version does not match the expected package, repository, or owner.')
  return true
}

export async function publishRelease(
  version: string,
  {
    request = fetch,
    run = runCommand,
    log = console.log,
  }: {
    request?: RegistryFetch
    run?: RunCommand
    log?: (message: string) => void
  } = {},
): Promise<void> {
  // A registry outage is not a missing version.
  if (await isPublished(version, request)) {
    log(`npm: ${version} is already published; skipping.`)
    return
  }
  try {
    // Without a tag, npm makes every upload `latest`, prereleases included.
    // A prerelease has a hyphen before any `+` build metadata.
    const tag = version.split('+')[0]!.includes('-') ? ['--tag', 'next'] : []
    await run(['bun', 'publish', '--cwd', 'packages/gau', '--registry', npmRegistry, ...tag])
  } catch (error) {
    // An upload may have succeeded even when the client did not receive its response.
    if (!(await isPublished(version, request))) throw error
    log(`npm: ${version} was confirmed published after the command failed.`)
  }
}

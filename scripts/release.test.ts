import { describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { syncBunLock } from './release-prepare'
import { release } from './release'
import { assertVersion, isPublished, npmManifest, publishRelease, type RegistryFetch } from './release-shared'

const version = '1.6.1'
function metadata(_url: string): object {
  return {
    name: '@rttnd/gau',
    version,
    repository: { url: 'git+https://github.com/Rettend/gau.git' },
    maintainers: [{ name: 'rettend1' }],
  }
}
const missing: RegistryFetch = async () => new Response(null, { status: 404 })
const published: RegistryFetch = async (url) => Response.json(metadata(url))

describe('release version synchronization', () => {
  test('rejects invalid versions', () => {
    for (const value of ['1.6', '01.6.1', '1.6.1; echo bad', '1.6.1-01']) expect(() => assertVersion(value)).toThrow()
    expect(() => assertVersion('1.6.1-rc.2+build.3')).not.toThrow()
  })

  test('synchronizes the lockfile from npm without touching other dependency versions', async () => {
    const root = await mkdtemp(
      resolve(process.env.LOCALAPPDATA ? resolve(process.env.LOCALAPPDATA, 'Temp/opencode') : tmpdir(), 'gau-release-'),
    )
    try {
      await mkdir(resolve(root, npmManifest, '..'), { recursive: true })
      await Bun.write(resolve(root, npmManifest), JSON.stringify({ name: '@rttnd/gau', version }))
      const bunLock = {
        workspaces: { 'packages/gau': { name: '@rttnd/gau', version: '1.6.0' } },
        packages: { other: '0.1.0' },
      }
      await Bun.write(resolve(root, 'bun.lock'), JSON.stringify(bunLock))
      await syncBunLock(root, async (args, cwd) => {
        expect(args).toEqual(['bun', 'install', '--lockfile-only', '--ignore-scripts', '--offline'])
        expect(cwd).toBe(root)
        bunLock.workspaces['packages/gau'].version = version
        await Bun.write(resolve(root, 'bun.lock'), JSON.stringify(bunLock))
      })
      await expect(
        syncBunLock(root, async () => {
          bunLock.packages.other = '0.2.0'
          await Bun.write(resolve(root, 'bun.lock'), JSON.stringify(bunLock))
        }),
      ).rejects.toThrow('unrelated Bun dependencies')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
test('checks npm authentication before the release CLI and forwards retry arguments', async () => {
  const commands: string[][] = []
  await release(['--publish-only'], async (args) => {
    commands.push(args)
  })
  expect(commands[0]?.slice(0, 3)).toEqual(['bun', 'pm', 'whoami'])
  expect(commands[1]).toEqual(['bun', 'node_modules/@rttnd/release/dist/cli.js', '--publish-only'])
  commands.length = 0
  await release(['--help'], async (args) => {
    commands.push(args)
  })
  expect(commands).toHaveLength(1)
  commands.length = 0
  await expect(
    release([], async (args) => {
      commands.push(args)
      throw new Error('not logged in')
    }),
  ).rejects.toThrow('npm authentication')
  expect(commands).toHaveLength(1)
})

describe('registry-aware publication', () => {
  test('only HTTP 404 is treated as missing', async () => {
    expect(await isPublished(version, missing)).toBe(false)
    for (const status of [401, 403, 429, 500]) {
      await expect(isPublished(version, async () => new Response(null, { status }))).rejects.toThrow(`HTTP ${status}`)
    }
    await expect(
      isPublished(version, async () => {
        throw new Error('offline')
      }),
    ).rejects.toThrow('offline')
    await expect(isPublished(version, async () => new Response('not json'))).rejects.toThrow()
  })

  test('encodes the scoped npm name and requires the exact version and known identity', async () => {
    let requested = ''
    expect(
      await isPublished(version, async (url) => {
        requested = url
        return Response.json(metadata(url))
      }),
    ).toBe(true)
    expect(requested).toBe(`https://registry.npmjs.org/%40rttnd%2Fgau/${version}`)
    for (const patch of [
      { name: 'wrong' },
      { version: '1.6.0' },
      { repository: { url: 'https://github.com/other/gau' } },
      { maintainers: [{ name: 'other' }] },
    ]) {
      await expect(isPublished(version, async (url) => Response.json({ ...metadata(url), ...patch }))).rejects.toThrow(
        'expected package',
      )
    }
  })

  test('publishes only when the version is missing', async () => {
    const commands: string[][] = []
    await publishRelease(version, {
      request: missing,
      run: async (args) => {
        commands.push(args)
      },
    })
    expect(commands.map((args) => args[0])).toEqual(['bun'])
    await publishRelease(version, {
      request: published,
      run: async (args) => {
        commands.push(args)
      },
      log: () => {},
    })
    expect(commands).toHaveLength(1)
  })

  test('publishes prereleases under the next tag', async () => {
    const commands: string[][] = []
    const run = async (args: string[]) => {
      commands.push(args)
    }
    await publishRelease('2.0.0-rc.1', { request: missing, run })
    await publishRelease(version, { request: missing, run })
    await publishRelease('2.0.0+build-1', { request: missing, run })
    expect(commands[0]?.slice(-2)).toEqual(['--tag', 'next'])
    expect(commands[1]).not.toContain('--tag')
    expect(commands[2]).not.toContain('--tag')
  })

  test('a registry error prevents the upload', async () => {
    const commands: string[][] = []
    await expect(
      publishRelease(version, {
        request: async () => new Response(null, { status: 503 }),
        run: async (args) => {
          commands.push(args)
        },
      }),
    ).rejects.toThrow('HTTP 503')
    expect(commands).toHaveLength(0)
  })

  test('a failed command continues only if that exact upload is confirmed', async () => {
    let uploaded = false
    const commands: string[] = []
    await publishRelease(version, {
      request: async (url) => (uploaded ? published(url, {}) : missing(url, {})),
      run: async (args) => {
        commands.push(args[0]!)
        uploaded = true
        throw new Error('response lost')
      },
      log: () => {},
    })
    expect(commands).toEqual(['bun'])
    await expect(
      publishRelease(version, {
        request: missing,
        run: async () => {
          throw new Error('permission denied')
        },
      }),
    ).rejects.toThrow('permission denied')
  })
})

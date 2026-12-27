import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vite-plus/test'

const run = promisify(execFile)
const cli = fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url))
const source = fileURLToPath(new URL('../../src/adapters/drizzle/*/index.ts', import.meta.url)).replaceAll('\\', '/')

function schema(...args: string[]) {
  return run('bun', [cli, 'schema', ...args])
}

it('prints usable PostgreSQL and SQLite schema files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gau-schema-'))
  try {
    for (const dialect of ['pg', 'sqlite']) {
      const { stdout, stderr } = await schema('--dialect', dialect)
      expect(stderr).toBe('')
      expect(stdout).toContain(`from '@rttnd/gau/adapters/drizzle/${dialect}'`)
      await writeFile(join(directory, `${dialect}.ts`), stdout)
    }
    await writeFile(join(directory, 'check.ts'), `
import { users as pgUsers, accounts as pgAccounts, verification as pgVerification } from './pg'
import { users as sqliteUsers, accounts as sqliteAccounts, verification as sqliteVerification } from './sqlite'

export const pg: ['auth_users', 'auth_accounts', 'verification'] = [pgUsers._.name, pgAccounts._.name, pgVerification._.name]
export const sqlite: ['auth_users', 'auth_accounts', 'verification'] = [sqliteUsers._.name, sqliteAccounts._.name, sqliteVerification._.name]
`)
    const config = join(directory, 'tsconfig.json')
    await writeFile(config, JSON.stringify({
      compilerOptions: {
        module: 'Preserve',
        moduleResolution: 'bundler',
        target: 'ESNext',
        paths: { '@rttnd/gau/adapters/drizzle/*': [source] },
        strict: true,
        skipLibCheck: true,
        types: [],
      },
      include: ['*.ts'],
    }))
    await run('bun', ['tsgo', '--noEmit', '-p', config])
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000) // Starts three processes, which can take longer than the default on a busy machine.

it('writes to --out without also printing or overwriting an existing file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gau-schema-'))
  try {
    const path = join(directory, 'my schema.ts')
    expect((await schema('--dialect=sqlite', '--out', path)).stdout).toBe('')
    const expected = (await schema('--dialect', 'sqlite')).stdout
    expect(await readFile(path, 'utf8')).toBe(expected)
    await expect(schema('--dialect', 'pg', '--out', path)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('EEXIST') })
    expect(await readFile(path, 'utf8')).toBe(expected)
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

it('rejects an unknown dialect with the supported choices', async () => {
  await expect(schema('--dialect', 'mysql')).rejects.toMatchObject({
    code: 1,
    stdout: '',
    stderr: expect.stringContaining('Unknown dialect "mysql". Use --dialect pg or --dialect sqlite.'),
  })
})

it('requires --dialect', async () => {
  await expect(schema()).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining('Missing --dialect.'),
  })
})

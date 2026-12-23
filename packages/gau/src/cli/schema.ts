import { writeFile } from 'node:fs/promises'
import process from 'node:process'
import { parseArgs } from 'node:util'

export async function printSchema(args: string[]) {
  const { values: { dialect, out } } = parseArgs({
    args,
    options: {
      dialect: { type: 'string' },
      out: { type: 'string' },
    },
  })
  if (dialect !== 'pg' && dialect !== 'sqlite') {
    const problem = dialect === undefined ? 'Missing --dialect.' : `Unknown dialect "${dialect}".`
    throw new Error(`${problem} Use --dialect pg or --dialect sqlite.`)
  }

  const source = `import { gauSchema } from '@rttnd/gau/adapters/drizzle/${dialect}'

export const { users, accounts, verification } = gauSchema()
`
  if (out !== undefined) {
    await writeFile(out, source, { flag: 'wx' })
  }
  else {
    process.stdout.write(source)
  }
}

#!/usr/bin/env node
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { printSchema } from './schema'

const usage = `Usage:
  bunx gau secret [--es256]
  bunx gau schema --dialect pg|sqlite [--out <file>]`

async function generateAuthSecret(es256: boolean): Promise<{ secret: string, publicKey?: string }> {
  if (!es256)
    return { secret: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url') }

  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )

  const [privateKey, publicKey] = await Promise.all([
    crypto.subtle.exportKey('pkcs8', keyPair.privateKey),
    crypto.subtle.exportKey('spki', keyPair.publicKey),
  ])
  return { secret: Buffer.from(privateKey).toString('base64url'), publicKey: Buffer.from(publicKey).toString('base64url') }
}

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === 'secret') {
    const es256 = args.includes('--es256')
    const { secret, publicKey } = await generateAuthSecret(es256)
    console.log(`Add this to your .env file:\n\nAUTH_SECRET=${secret}`)
    console.log(`\nPass AUTH_SECRET explicitly as jwt.secret${es256 ? " with jwt.algorithm set to 'ES256'" : ''}.`)
    if (publicKey)
      console.log(`\nPublic key (base64url SPKI): ${publicKey}`)
  }
  else if (args[0] === 'schema') {
    await printSchema(args.slice(1))
  }
  else {
    console.log(usage)
  }
}

main().catch((error: unknown) => {
  console.error(`gau: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})

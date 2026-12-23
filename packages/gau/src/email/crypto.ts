import { hex } from '../shared/hex'

export function randomSecret(): string {
  return hex(crypto.getRandomValues(new Uint8Array(32)))
}

export async function sha256(value: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
}

export function randomCode(): string {
  const values = new Uint32Array(1)
  do {
    crypto.getRandomValues(values)
  } while (values[0]! >= 4294000000)
  return String(values[0]! % 1000000).padStart(6, '0')
}

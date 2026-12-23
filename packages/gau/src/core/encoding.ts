/** Dependency-free helpers shared by server and client code. */

export function base64UrlEncode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** PKCE S256 challenge: the base64url SHA-256 digest of `value`. */
export async function s256(value: string): Promise<string> {
  return base64UrlEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}

/** 32 random bytes as base64url, for OAuth state, nonces, PKCE verifiers and one-time codes. */
export function randomToken(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)))
}

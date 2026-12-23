export const steamEndpoint = 'https://steamcommunity.com/openid/login'
export const steamNamespace = 'http://specs.openid.net/auth/2.0'
export const steamid = '76561198000000000'
export const steamSignedFields = [
  'op_endpoint',
  'identity',
  'claimed_id',
  'return_to',
  'response_nonce',
  'assoc_handle',
]
export const steamVerification = `ns:${steamNamespace}\nis_valid:true\n`

export function steamAssertion(returnTo: string, overrides: Record<string, string | undefined> = {}): URL {
  const url = new URL(returnTo)
  const fields = {
    ns: steamNamespace,
    mode: 'id_res',
    op_endpoint: steamEndpoint,
    identity: `https://steamcommunity.com/openid/id/${steamid}`,
    claimed_id: `https://steamcommunity.com/openid/id/${steamid}`,
    return_to: returnTo,
    response_nonce: `${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}unique-response`,
    assoc_handle: 'association',
    signed: steamSignedFields.join(','),
    sig: 'signature',
    ...overrides,
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) url.searchParams.set(`openid.${key}`, value)
  }
  return url
}

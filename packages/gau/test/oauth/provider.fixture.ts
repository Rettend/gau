export function authorizationContext(callbackUri = 'https://app.example/api/auth/callback/provider') {
  return {
    state: 'state',
    codeVerifier: 'code-verifier',
    callbackUri,
    request: new Request('https://app.example/api/auth/provider'),
  }
}

export function callbackContext(callbackUri?: string) {
  const context = authorizationContext(callbackUri)
  return { ...context, code: 'code', request: new Request(context.callbackUri) }
}

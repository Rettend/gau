# gau-client

Sign in to a Gau server from a Rust app without Tauri. The client runs on Tokio and keeps the session token in memory by default. The default HTTP client trusts the certificates your operating system trusts, so servers behind a private or corporate certificate authority work. On Android it uses a bundled list of public certificate authorities instead.

Requires Rust 1.88 or later. On Linux, the `keyring` feature needs the D-Bus development files and pkg-config at build time (`libdbus-1-dev` and `pkg-config` on Debian and Ubuntu).

Android is untested. The `open` and `keyring` features don't work there, so your app must supply a browser opener, a `TokenStore` and the `android.permission.INTERNET` permission.

## Setup

Use the full URL of your Gau auth handler, including its path, such as `https://example.com/api/auth`. The server must use the `auto` or `token` session strategy.

Register a custom URL scheme with your app's operating system and allow it on the Gau server, for example `redirectSchemes: ['com.example.app:']`. The OAuth provider still redirects to the **server's** callback, not to the app's callback.

## Sign in

Enable the `open` feature to use the system browser, or pass your own opener.

```rust
use gau_client::{open_in_browser, Client};

let client = Client::new("https://example.com/api/auth")?;
let sign_in = client.sign_in(
    "github",
    "com.example.app://oauth/callback",
    open_in_browser,
)?;

// In your deep link handler:
if sign_in.matches_callback(&callback_url) {
    sign_in.complete_sign_in(&callback_url).await?;
    let session = client.session().await?;
}
```

Both `SignIn` and `LinkAccount` let you call `matches_callback(&url)` before consuming the pending attempt. It checks the redirect destination, original query parameters and state. Keep waiting if it returns `false`. A matching URL can also report an error, so pass it to `complete_sign_in` or `complete_link` to get the result.

A successful callback stores the bearer token. Drop the pending sign-in if the user closes the browser or restarts the flow. If the user cancels at the provider, Gau returns to the app with `error=access_denied` (`Error::OAuthCancelled`). Other error callbacks can carry a Gau error code.

If you sign out, clear a rejected token, or finish another sign-in, a pending sign-in can no longer change the session. Its completion returns `Error::Superseded`.

`Client::sign_in_loopback` instead waits for a browser callback on a random `127.0.0.1` port with a timeout. The Gau server must allow it with `createAuth({ allowLoopbackRedirects: true })`.

## Manage a session

- `session()` returns the user, session claims, linked accounts, and configured providers. When Gau refreshes the session, the client saves the new token, so an app that only calls `session()` stays signed in. If Gau rejects the stored token with `401 SESSION_INVALID`, the client clears it and fetches the signed-out response.
- `link_account(...)` opens a one-time browser URL. Call `complete_link(...)` with the delivered URL. `link_account_loopback(...)` waits for the callback instead. Linking keeps the current session; call `session()` afterwards to see the new account.
- `unlink_account(provider)` removes a linked account. Gau applies the server's unlinking policy.
- `sign_out(false)` discards the local token and asks Gau to sign out. The token is discarded right away, even if it can't be read or the request fails, and the error is still returned. Use `sign_out(true)` to revoke sessions for the user on a server that supports revocation.

To persist a session across restarts, enable the `keyring` feature and pass `KeyringTokenStore::new(service, account)?` to `with_token_store`. Choose a separate service/account slot for each application and Gau server. Linux needs a running Secret Service. Windows can't save a token longer than 2,560 bytes, which large custom claims can reach.

To call a same-origin application API, read `session_token()` and send it as `Authorization: Bearer <token>`. Gau's framework middleware may return a newer token in the `X-Refreshed-Token` header; call `apply_refreshed_token(&sent_token, &response)` to save it. The client handles this header on its own requests.

A custom `TokenStore` reports failures as `Error::TokenStore` with the underlying error as its source. `KeyringTokenStore` passes the keyring error through the same way.

Gau API errors return `Error::Api` with the HTTP status and typed error. Use `error.code()` and `error.status()` to inspect them; an unknown code is stored as `Error::Other` inside `Error::Api`. An HTTP failure without a Gau error body returns `Error::HttpStatus`.

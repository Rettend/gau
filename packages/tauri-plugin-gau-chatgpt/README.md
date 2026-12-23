# @rttnd/gau-chatgpt

Native ChatGPT account connections for Tauri desktop apps. Sign in through the system browser, save accounts, and make OpenAI requests from your frontend without exposing credentials.

## Setup

Add the frontend package:

```sh
bun add @rttnd/gau-chatgpt @tauri-apps/api@2
```

Add the Rust plugin from your app's `src-tauri` directory:

```sh
cargo add tauri-plugin-gau-chatgpt
```

Register the plugin on your Tauri builder:

```rust
tauri::Builder::default()
    .plugin(tauri_plugin_gau_chatgpt::init())
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
```

Add `gau-chatgpt:default` to your window's capability permissions:

```json
{
  "permissions": ["core:default", "gau-chatgpt:default"]
}
```

The plugin uses your Tauri `productName`, `identifier`, and app-local data directory. Keep the identifier stable. Credentials are encrypted with a key held in the operating system's credential store. Linux needs a running, unlocked Secret Service keyring.

Requests to OpenAI trust the operating system's certificates and use the system proxy, so they work behind a proxy that inspects TLS.

## Frontend

```ts
import { createChatGPT } from '@rttnd/gau-chatgpt'

const chatgpt = createChatGPT()
const account = await chatgpt.signIn()

if (account.status === 'ready') {
  const fetch = chatgpt.createFetch(account.id)
  const response = await fetch('https://api.openai.com/v1/models')
  if (!response.ok) throw new Error(`Could not load models (${response.status})`)
  const catalog = await response.json()
}
```

Use `listAccounts()` to let users select a saved account and `signOut(account.id)` to disconnect it. `close()` cancels the client's pending work without signing out.

If saved accounts can't be read, for example because the operating system's credential store lost their key, calls fail with the `store_unreadable` error code. Offer `reset()` in that case: it deletes every saved account so the user can connect again. It can't revoke the old tokens with OpenAI. `gau-chatgpt:default` doesn't include it, so any page in the window can't wipe the accounts; add `gau-chatgpt:allow-chatgpt-reset` to the capability to use it.

The fetch function supports OpenAI's model catalog and streaming Responses API. For `POST /v1/responses`, send a JSON object with `store: false`, `stream: true` and an `input` array. See the [ChatGPT guide](https://gau.rettend.me/providers/chatgpt/#local-apps) for account states, inference requests, and OpenAI's eligibility rules.

## Development

Run from the repository root:

```sh
bun run check:tauri
bun run test:tauri
bun run check:chatgpt
bun run test packages/tauri-plugin-gau-chatgpt
bun run --cwd packages/tauri-plugin-gau-chatgpt test:pack
cargo fmt --manifest-path packages/tauri-plugin-gau-chatgpt/Cargo.toml --check
```

Keep the versions in `package.json` and `Cargo.toml` equal. `test:pack` builds the bindings and checks the contents of a local npm tarball without publishing it.

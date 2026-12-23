# Gau with SvelteKit and Tauri desktop

The app opens your system browser for GitHub, Google or Microsoft sign-in. The provider redirects to the SvelteKit server, which returns a one-time code to `gau://oauth/callback`. The app exchanges the code for a session.

Install the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/), [build the workspace](../../README.md#examples) and build the ChatGPT bindings from the repository root:

```sh
bun run --cwd packages/tauri-plugin-gau-chatgpt build
```

Copy `.env.example` to `.env` in this directory.

- Set `AUTH_SECRET` to a random secret of at least 32 bytes.
- Set `TURSO_DB_URL=file:local.db` and leave `TURSO_AUTH_TOKEN` empty for local SQLite, or provide a Turso development database URL and token.
- Set `PUBLIC_API_URL=http://localhost:4173/api/auth`. The Tauri CLI starts the SvelteKit dev server on port 4173.
- Add your OAuth credentials. Register `http://localhost:4173/api/auth/callback/github` for GitHub, or replace `github` with `google` or `microsoft`.

Run these commands from this directory:

```sh
bun run db:push
bun run tauri dev
```

Sign in and allow the browser to reopen the app. A packaged app needs a hosted SvelteKit backend. Set `PUBLIC_API_URL` to its HTTPS URL including `/api/auth`, and register the matching provider callbacks before building.

**Connect ChatGPT** uses the [native ChatGPT plugin](../tauri-plugin-gau-chatgpt) independently of your app session. Leave `PUBLIC_API_URL` unset to skip app authentication.

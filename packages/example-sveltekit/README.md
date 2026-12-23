# Gau with SvelteKit

The server reads the client-safe session in [the root layout](src/routes/+layout.server.ts). `AuthProvider` uses it for the first render. The Account and Protected pages also check the session on the server and redirect signed-out visitors home.

[Build the workspace](../../README.md#examples), then copy `.env.example` to `.env` in this directory.

- Set `AUTH_SECRET` to a random secret of at least 32 bytes.
- For local SQLite, set `TURSO_DB_URL=file:local.db` and leave `TURSO_AUTH_TOKEN` empty. For Turso, use a development database URL and token.
- Set `PUBLIC_ENABLE_OFFLINE_DEMO_LOGIN=true` to try the app without an OAuth account. For OAuth, fill in the credentials for each provider you want to use. Register `http://localhost:5173/api/auth/callback/github` for GitHub, or replace `github` with `google`, `microsoft`, `facebook` or `discord`.

Run these commands from this directory:

```sh
bun run db:push
bun run dev
```

Open <http://localhost:5173>, sign in and reload `/protected` to see the server-rendered session.

To try impersonation, create a second user by signing in with another account. Use **Toggle Role** to make your test user an admin, then choose the other user. Only admins can list users. The role toggle and offline demo login are available only in the dev server.

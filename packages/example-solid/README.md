# Gau with Solid 2

This example uses `@solidjs/vite-plugin` start mode, `filesystem-routing` and `@rttnd/gau/solid`.

[Build the workspace](../../README.md#examples), then copy `.env.example` to `.env` in this directory.

- Set `AUTH_SECRET` to a random secret of at least 32 bytes.
- Set `TURSO_DB_URL` and `TURSO_AUTH_TOKEN` for a development database.
- Set `RESEND_TOKEN` to your Resend API key. The default sender, `Gau <onboarding@resend.dev>`, can only send to your Resend account address. To send to other people, verify a domain in Resend and set `EMAIL_FROM` to an address on it.
- For OAuth, add the credentials for the providers you want to try. Register `http://localhost:5173/api/auth/callback/github` for GitHub, or replace `github` with `google` or `microsoft`.

From this directory, create the tables and start the dev server:

```sh
bun run db:push
bun run dev
```

Open <http://localhost:5173>. Enter your email to receive a code and a sign-in link. Enter the code in the app, or open the link in the browser where you requested it. You can also link an email after signing in with a social account.

To preview a production build, set `AUTH_BASE_URL` to the public origin used in email links, without `/api/auth`. Set `VITE_API_URL` to the same origin followed by `/api/auth`, then run `bun run build` and `bun run preview`.

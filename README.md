<h1 align="center">gau</h1>
<p align="center">
  /ɡɔː/ <br>
  <strong>good auth</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@rttnd/gau"><img src="https://img.shields.io/npm/v/%40rttnd%2Fgau?color=red" alt="NPM Version"></a>
</p>

**Read the docs**: [gau.rettend.me](https://gau.rettend.me)

- **Sign-in methods** - OAuth providers (GitHub, Google, Microsoft, Discord, Facebook, Steam, ChatGPT, any OIDC or OAuth 2.0 provider) and email, with account linking
- **Frameworks** - Integrations for SvelteKit, Solid, Marko, Astro, Bun.serve and Elysia, and a core handler for any Fetch-based server
- **Runtimes** - The server uses Web Crypto and Fetch and runs on Bun, Node, Deno and Cloudflare Workers. Clients work in browsers, Tauri apps and Rust
- **Databases** - A Drizzle adapter for SQLite and PostgreSQL, an in-memory adapter, or your own

## packages

- [`@rttnd/gau`](packages/gau): the auth library
- [`gau-client`](packages/gau-client): a Rust client for native apps that sign in through a gau server
- [`@rttnd/gau-chatgpt`](packages/tauri-plugin-gau-chatgpt): ChatGPT account connections for Tauri apps, with the `tauri-plugin-gau-chatgpt` Rust plugin. It is versioned and released separately from `@rttnd/gau`.

## examples

Run the examples from the workspace. They import the local library build and UI from [example-shared](packages/example-shared).

```sh
git clone https://github.com/Rettend/gau.git
cd gau
bun install --frozen-lockfile
bun run build
```

Choose an app and follow its README to configure `.env` and start the dev server. To generate an `AUTH_SECRET`, run `bun packages/gau/dist/src/cli/index.js secret` from the repository root.

- [SvelteKit](packages/example-sveltekit): server-rendered sessions, roles and impersonation. You can try it without OAuth credentials.
- [Tauri desktop](packages/example-sveltekit-tauri): SvelteKit with browser sign-in and a separate ChatGPT connection demo.
- [Tauri mobile](packages/example-sveltekit-tauri-mobile): SvelteKit with Android deep links.
- [Solid 2](packages/example-solid): Vite start mode with OAuth, email codes and sign-in links.
- [Astro 7](packages/example-astro), [Marko Run](packages/example-marko-run), [Bun.serve](packages/example-bun) and [Elysia](packages/example-elysia) keep users in memory until the server restarts.

The SvelteKit and Solid examples use Drizzle with SQLite or Turso. Use a fresh development database for `db:push`. To keep data from an older example, follow the [2.0 migration guide](https://gau.rettend.me/guides/migrating-to-2/) first. The examples use `users` and `accounts` as their table names.

If you edit the library, run `bun run build` again or keep `bun run dev` running at the root, then restart the example.

## contributing

Use Bun 1.4.2 and Node 24.21.0 (see `.node-version`) for workspace development. Install dependencies with `bun install --frozen-lockfile`, then run `bun run build`, `bun run check`, and `bun run test`.

Vite+ provides the test runner, library bundler, and the Vite-based example builds. `bun run build` caches the library output; `bun run check` runs the framework-specific typechecks. Run `bun run test:all --run` for both test projects.

`bun run lint` runs Oxlint without changing files. Use `bun run fmt -- <files>` to format selected files. The repository-wide Oxfmt pass is deferred, so `bun run fmt:check` reports existing style differences. Astro uses its own build tool.

Pull requests are welcome for new OAuth providers, database adapters, framework integrations and platform integrations.

## license

MIT

# gau

## Workspace

- Use `bun` only. The repo pins `bun@1.4.2` and Node 24 in `.node-version`; CI installs with `bun install --frozen-lockfile`.
- This is a Bun workspace, but root `build`, `check`, `check:test`, `test`, `test:pg`, and `dev` target `packages/gau`. Root `lint` runs Vite+ Oxlint across the repo without modifying files.
- Vite+ 1.0 manages Vite, Vitest, Oxlint, Oxfmt, and library packaging. Use Bun scripts to invoke it. Astro 7 and the Solid example use Vite 8 through Vite+.
- CI runs the fast and PostgreSQL Vitest projects, library typechecks, Oxlint, the library build, and docs checks. If you change example apps, run their relevant checks yourself.

## Package Map

- `packages/gau` is the published library.
- `packages/gau/src/core` is the framework-agnostic auth engine and HTTP handler.
- `packages/gau/src/adapters` exports `drizzle` and `memory`; `oauth` holds providers; `client` holds vanilla/Svelte/Solid helpers; `sveltekit`, `solid`, and `runtimes/tauri` are integration layers.
- `packages/gau/test` mirrors `packages/gau/src`.
- `packages/docs` is the Astro/Nimbus docs site, with locally owned layouts and components.
- `packages/tauri-plugin-gau-chatgpt` holds the native Rust Tauri plugin for ChatGPT connections (`tauri-plugin-gau-chatgpt`, plugin name `gau-chatgpt`) and its npm bindings (`@rttnd/gau-chatgpt`, in `guest-js`). It is versioned separately from `@rttnd/gau`, which only contains the ChatGPT sign-in provider. Its bindings tests run in the root `fast` Vitest project.
- `packages/example-*` are standalone apps; root scripts do not verify them. They import `@rttnd/gau` from the built `packages/gau/dist`, whose source maps point at `src`. After changing the library, run `bun run build` or keep root `bun run dev` (`vp pack --watch`) running, then restart the example's dev server.

## Library Shape

- `packages/gau/src/index.ts` only re-exports `./core`; adapters, providers, clients, and framework integrations are consumed through subpath exports in `packages/gau/package.json`.
- `src/core/createAuth.ts` and `src/core/handler.ts` are the real engine. `src/sveltekit` and `src/solid` mostly wrap `createHandler(auth)` and attach framework-specific session helpers.
- `createHandler` owns the auth route surface: `GET /session`, `GET /link/:provider`, `GET /callback/:provider`, `GET /:provider`, `POST /link/:provider` (confirms a link handoff), `POST /signout`, `POST /token`, `POST /unlink/:provider`.
- Preserve the server/client session split: `GauServerSession` may include linked-account tokens, while `toClientSession()` strips sensitive account data and removes `session.id` before serialization.
- Tauri-specific login/link/token bridge logic lives under `src/runtimes/tauri`; Svelte and Solid clients call into it when `isTauri()` is true.

## Commands

- Default library verification: `bun run check && bun run test`
- Add `bun run test:pg` when touching the Postgres Drizzle adapter.
- Add `bun run build` when changing public exports, build logic, or client entrypoints.
- Native Tauri verification: `bun run check:tauri`, `bun run test:tauri`, and `cargo fmt --manifest-path packages/tauri-plugin-gau-chatgpt/Cargo.toml --check`. Changes to the native bridge also need `bun run check:chatgpt`, the bindings tests (`bun run test packages/tauri-plugin-gau-chatgpt`), and `bun run --cwd packages/tauri-plugin-gau-chatgpt build`.
- Releases (`bun run release`) cover `@rttnd/gau` only. Publish `@rttnd/gau-chatgpt` and the crate manually, keeping their versions equal (`cargo publish --manifest-path packages/tauri-plugin-gau-chatgpt/Cargo.toml`, `bun publish --cwd packages/tauri-plugin-gau-chatgpt`). Publish the `gau-client` crate manually too (`cargo publish --manifest-path packages/gau-client/Cargo.toml`). `bun run release:cargo:check` dry-runs both crates.
- Single fast test file: `bun run test --run packages/gau/test/core/createAuth.test.ts`
- PG adapter test file: `bun run test:pg --run packages/gau/test/adapters/drizzle/pg.test.ts`
- Docs/examples use package-local scripts, e.g. `bun run --cwd packages/docs check` or `bun run --cwd packages/example-sveltekit check`.
- Docs verification: run package-local `check`, `build`, then `lint:docs`, followed by root `bun run test:docs`. Nimbus link lint needs the route manifest from a successful build.
- `bun run fmt -- <files>` formats selected files; `bun run fmt:check` checks the whole repo. Repository-wide formatting is deferred, so existing style differences are expected. Keep formatting changes focused.

## Docs

- Update docs only for meaningful public behavior, setup, or API changes readers need. Do not narrate refactors, internal safeguards, implementation work, or routine changes.
- Put each requirement in one place and match the style of nearby docs.

## Repo Quirks

- `packages/gau` typechecking uses `tsgo`, not `tsc`. `bun run check` also runs the separate client tsconfigs under `src/client/solid` and `src/client/svelte`; plain `tsc` misses those.
- Lint scripts use Oxlint and are read-only. Keep the framework-specific typechecks; `vp check` does not replace them.
- Root `vite.config.ts` contains lint, formatting, and test configuration. Its two test projects are `fast` (all tests except the PostgreSQL adapter) and `pg` (only that adapter).
- The `pg` suite uses in-memory `@electric-sql/pglite`, so it does not require an external Postgres service.
- `packages/gau/vite.config.ts` configures `vp pack`: it builds every `src/**/index.{ts,tsx,svelte,svelte.ts}` entry, generates declarations with `bun tsgo` plus `svelte2tsx`, and copies `.svelte` components into `dist`. Solid JSX and Svelte runes remain uncompiled for consuming apps. New public entrypoints need both an `index.*` file and a matching `packages/gau/package.json` `exports` entry.
- `bun run build` uses the cached `bundle` task. Its inputs include source, package/compiler config, and the workspace lockfile; outputs are `packages/gau/dist/**`. `bun run --cwd packages/gau vp pack` forces a fresh build.
- Test runs write reports to the ignored `coverage/` directory.
- The docs deploy with Cloudflare's `cf` CLI from `packages/docs/cloudflare.config.ts` (`bun run --cwd packages/docs deploy`). The SvelteKit examples keep their `wrangler.toml`, because `cf` doesn't support SvelteKit yet.
- Auth `POST` routes except `POST /token` enforce origin checks via `trustedOrigins` (full origins); development also auto-trusts plain HTTP `localhost`, `127.0.0.1` and `[::1]`.

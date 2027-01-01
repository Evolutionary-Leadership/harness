---
sources:
  - package.json
  - .nvmrc
  - .postgres-version
  - railpack.json
  - pnpm-workspace.yaml
  - scripts/check-stack.ts
---

# Stack

**The one place this repository names a version.** Every other doc points here.
`pnpm check:docs` runs `scripts/check-stack.ts`, which fails when the tables
below and `package.json`, `.nvmrc`, `.postgres-version` or `railpack.json`
disagree, so a version changed in one place and not the other cannot merge.

Every dependency is pinned exactly (no `^`, no `~`): an upgrade is a deliberate
edit, never a silent resolution change. The pins below latest are deliberate too,
each with the command that tells you when its reason is gone.

## Runtime and tooling

| Tool | Version | Source of truth |
|---|---|---|
| Node.js | 24 | `.nvmrc` (CI reads it); `engines.node` is `>=24 <25`; `railpack.json` pins Railway's build; `nodeVersion` in `pnpm-workspace.yaml` is its floor, `24.0.0` |
| pnpm | 10.34.9 | `packageManager` in `package.json` |
| PostgreSQL | 18 | `.postgres-version` (CI's service, Testcontainers, `scripts/test-db.sh`) |

`engineStrict` in `pnpm-workspace.yaml` makes install fail, instead of warn,
when a dependency's `engines.node` rejects the Node it is checked against, and
`nodeVersion` makes that the floor of this repository's promise (`24.0.0`)
rather than whichever Node runs the install. Without the floor, CI on the newest
24.x would accept a dependency that needs a later 24 minor than `>=24 <25`
promises.

## Packages

| Package | Version | Role |
|---|---|---|
| `next` | 16.4.6 | App Router, Server Components, Server Actions |
| `react` | 19.3.1 | UI |
| `react-dom` | 19.3.1 | UI |
| `@tanstack/react-query` | 5.107.1 | The optimistic client cache ([optimistic-ui.md](./optimistic-ui.md)) |
| `@dnd-kit/core` | 6.3.1 | Drag to reorder |
| `@dnd-kit/sortable` | 10.0.0 | Drag to reorder |
| `@dnd-kit/utilities` | 3.2.2 | Drag to reorder |
| `drizzle-orm` | 0.45.4 | Query builder and schema ([data-model.md](./data-model.md)) |
| `postgres` | 3.4.9 | The postgres-js driver under Drizzle |
| `better-auth` | 1.7.20 | Auth: database sessions, argon2id, no cookie cache |
| `@node-rs/argon2` | 2.2.2 | The argon2id password hasher |
| `zod` | 4.6.7 | Validation at every boundary |
| `pino` | 10.4.0 | Logging (`src/lib/logger.ts`) |
| `typescript` | 6.0.3 | Strict typing |
| `eslint` | 9.39.5 | Lint |
| `eslint-config-next` | 16.4.6 | Next's lint rules |
| `tailwindcss` | 4.3.5 | Styling |
| `@tailwindcss/postcss` | 4.3.5 | Styling |
| `drizzle-kit` | 0.31.11 | Migrations |
| `vitest` | 4.1.12 | Unit and integration tiers |
| `@testcontainers/postgresql` | 12.2.1 | Integration tier Postgres when Docker is there |
| `fast-check` | 4.10.2 | Property tests |
| `@playwright/test` | 1.65.0 | E2E tier |
| `tsx` | 4.23.15 | Runs the TypeScript scripts |
| `dotenv` | 17.4.2 | Loads `.env.local` for scripts |
| `@types/node` | 24.19.2 | Node types, on the same major as Node |
| `@types/react` | 19.3.0 | React types |
| `@types/react-dom` | 19.3.0 | React types |

## MCP packages

Present only when the project was set up with the MCP layer (`/setup mcp=yes`);
the checker skips a row whose package is not installed. `better-auth` and every
`@better-auth/*` package this repository installs directly stay on exactly one
version (helpers Better Auth pulls in itself, such as `@better-auth/utils`,
version separately).

| Package | Version | Role |
|---|---|---|
| `@modelcontextprotocol/server` | 2.4.0 | The MCP endpoint, one server per request |
| `@better-auth/mcp` | 1.7.20 | MCP authorization helpers |
| `@better-auth/oauth-provider` | 1.7.20 | The OAuth 2.1 authorization server |
| `@better-auth/cimd` | 1.7.20 | Client ID Metadata Documents |
| `@better-auth/core` | 1.7.20 | Shared Better Auth core |

## Pins below latest

Checked against the registry on 2026-11-11. Do not "fix" a pin without running
its recheck and finding the reason gone.

| Pin | Latest on 2026-11-11 | Why it stays | Recheck with |
|---|---|---|---|
| typescript 6.0.3 | 7.0.2 | `typescript-eslint` 8.72.2 (through `eslint-config-next`) peers `typescript >=4.8.4 <6.1.0`, and no `typescript-eslint` 9 exists. TypeScript 7 makes `pnpm lint` impossible to run | `npm view typescript-eslint peerDependencies` |
| eslint 9.39.5 | 10.14.0 | `eslint-plugin-react` 7.37.5, `eslint-plugin-import` 2.32.0 and `eslint-plugin-jsx-a11y` 6.10.2 peer ESLint 9 at most, all three through `eslint-config-next`. ESLint 9 is end of life (npm marks it unsupported): moving off it is an open owner decision, not a version bump | `npm view eslint-config-next dependencies`, then `npm view <plugin> peerDependencies` for each of the three |
| postgres 3.4.9 | 4.1.0 | No peer block (`drizzle-orm` peers `postgres >=3`), but 4.0 (2026-10-29) is a rewrite with behaviour changes, and Drizzle 0.45 is not known to be tested against it | `npm view drizzle-orm peerDependencies.postgres`, then `npm view postgres repository.url` and read its 4.x release notes |
| vitest 4.1.12 | 5.1.0 | No peer block; 5 changes defaults and needs its own migration | The migration guide on the site `npm view vitest homepage` names (Guide, Migration) |
| dotenv 17.4.2 | 18.0.10 | 18 removes preloading and `.env.vault` | Search the scripts for `-r dotenv/config` before taking 18 |
| pnpm 10.34.9 | 12.18.0 | 11 moves settings into `pnpm-workspace.yaml` wholesale; 12 is a Rust rewrite not yet confirmed on Railpack | `npm view pnpm@11 version`; then a Railpack build of a feature environment with `packageManager` raised |
| Node 24, `@types/node` 24.19.2 | 26, 26.6.6 | The conservative LTS line, by owner decision; 26 is the newer Active LTS | `curl -s https://nodejs.org/dist/index.json`, the newest entry of each line and its `lts` field; moving is an owner decision |

## Known advisories

`pnpm check:audit` runs on every pull request through the `check:` line and fails
on a high or critical advisory the change brings in. One that comes out later is
found by `.github/workflows/dependency-advisories.yml`, which keeps one issue about
it. `pnpm audit` lists everything. Three moderate advisories remain, all in development tooling, documented rather than
suppressed:

| Advisory | Reaches us through | Why it stays |
|---|---|---|
| esbuild <=0.24.2: a dev server answers cross-origin requests | `drizzle-kit` | Only `drizzle-kit`'s bundling uses it; no esbuild dev server runs |
| glob 9 to 14.0.1: AbortSignal cancellation bypass | `@testcontainers/postgresql` | Test tooling only; fixed when Testcontainers moves |
| minimatch 7 to 11.0.0: DoS through glob-part amplification | `@testcontainers/postgresql`, `eslint-config-next` | Test and lint tooling only, on patterns this repo writes |

## Changing a version

1. Check the registry: `npm view <package> version`, and the peer ranges of what
   depends on it. Never take a version from memory.
2. Edit `package.json` (exact version) and this file in the same commit; for Node,
   `.nvmrc`, `engines.node` and `railpack.json` together; for PostgreSQL,
   `.postgres-version` alone.
3. `pnpm install`, then `pnpm verify` and `pnpm check:audit`.
4. A pin below latest moves only when its recheck says the reason is gone; update
   its row, or delete it when the pin is gone.

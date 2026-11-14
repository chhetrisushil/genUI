# Getting started

This page takes a fresh machine to a running genUI dev server and a green unit run. For what each
setting does see [configuration.md](./configuration.md); for running it in production see
[operations.md](./operations.md); for using the product see [user-guide.md](./user-guide.md).

## Prerequisites

| Tool | Version | Notes |
|---|---|---|
| Node.js | 22 (what CI uses) | Anything older than 20.12 lacks `process.loadEnvFile`, which the server uses to read `.env`. The terminal studio also needs `--experimental-eventsource` (its scripts pass it). |
| pnpm | 10.10.0 | Pinned by `packageManager` in `package.json`. `corepack enable` picks it up. |
| Postgres | 17 locally | CI runs a 16 service. `pnpm db:local:start` needs the server binaries (`initdb`, `pg_ctl`, `psql`): `scripts/pg-local.sh` looks in `/Library/PostgreSQL/17/bin` and falls back to the ones on your `PATH`. |
| Git | any | For the sibling checkouts below. |

You do not need a Gemini key to run or test genUI: without one it serves deterministic offline
dashboards (see [LLM](#env-minimum)).

## The sibling layout

genUI is an app built on two **unpublished** sibling repositories. It consumes them through
filesystem links (`link:../loom-ui/...` in `pnpm.overrides`, `link:../../../loom/...` in
`apps/server/package.json`), so all three must sit side by side:

```text
workspace/
├── loom/       the durable-workflow framework   (built: pnpm -r build)
├── loom-ui/    the experience / rendering runtime (built: pnpm build)
└── genUI/      this repo
```

Both siblings are consumed as **built** `dist/`, so a checkout that was never built, or whose
source moved after the last build, fails with `TS2307` (typecheck) or `Failed to resolve entry for
package` (vitest).

### Which commits

Two pins decide which sibling commits genUI is built and tested against. Only one is written in this
repo.

1. **loom-ui** is pinned by `LOOM_UI_REF` in `.github/workflows/ci.yml` (the `env:` block of the
   `build-test` job):

   ```bash
   grep -E '^[[:space:]]*LOOM_UI_REF:' .github/workflows/ci.yml
   ```

2. **loom** is *not* pinned here. loom-ui's own workflow records the loom commit it was built and
   tested against as a full 40-hex `LOOM_REF` line, and genUI's CI reads that value out of its loom-ui
   checkout (the "Derive the loom revision from loom-ui's pin" step in `ci.yml`). It requires exactly
   one such line and fails otherwise. Do the same locally, after checking out loom-ui at its pin:

   ```bash
   grep -E '^[[:space:]]*LOOM_REF:[[:space:]]*[0-9a-f]{40}[[:space:]]*$' \
     ../loom-ui/.github/workflows/ci.yml
   ```

   Never add a second, independent loom pin in genUI: it could drift from the loom that loom-ui
   actually ran against.

Check each sibling out at its pin:

```bash
cd ../loom-ui && git fetch && git checkout <LOOM_UI_REF>
cd ../loom    && git fetch && git checkout <LOOM_REF from loom-ui>
```

Bumping `LOOM_UI_REF` is deliberate: check loom-ui out at the new commit, rebuild it (and loom at the
`LOOM_REF` that commit carries), run the full suite here, then change the line in the same PR.

### Build order

Order matters: loom first, then loom-ui (its `dist` embeds types from loom's `.d.ts`), then genUI.

```bash
cd ../loom    && pnpm install --frozen-lockfile && pnpm -r build
cd ../loom-ui && pnpm install --frozen-lockfile && pnpm build
cd ../genUI   && pnpm install --frozen-lockfile && pnpm build:libs
```

`pnpm build:libs` builds the `packages/*` libraries (`@genui/shared`, `@genui/client`,
`@genui/i18n`). Each is consumed from its `dist/` (its `types` and `exports` point there), so a
fresh checkout cannot typecheck or test until they are built. `pnpm typecheck`, `pnpm test` and
`pnpm test:integration` run it for you; running `pnpm -r typecheck` or `pnpm -r test` directly
skips it and fails with `TS2307`. If you later edit loom or loom-ui source, rebuild that sibling
before genUI sees the change.

## Env minimum

```bash
cp .env.example .env     # .env is git-ignored; never commit or paste it
```

Pick one:

- **Offline (no key).** Set `GENUI_LLM_OFFLINE=1`, or simply leave `GEMINI_API_KEY` empty. Generation
  is served by a deterministic provider that returns a standard sales-and-inventory dashboard labelled
  as an offline fallback. Every non-LLM feature works.
- **Live Gemini.** Set `GEMINI_API_KEY=<your key>` (`GOOGLE_API_KEY` is read as a fallback). The
  default model is `gemini-2.5-flash` (`GENUI_GEMINI_MODEL`). A live key still falls back to offline
  on a quota or outage error.

Quote any `.env` value containing a space, `$`, `;`, `&`, `(` or an inline `#`
(`KEY="a value"`): the server reads `.env` with Node's `loadEnvFile` but `db:setup` runs it through
bash `source`, and the two parse unquoted special characters differently.

The rest of `.env.example` has working dev defaults. Pay attention to the two `DATABASE_URL_*` lines:
their port must match the Postgres you start next.

## Postgres

genUI needs two databases on one server: `genui_loom` (loom's durable log plus the `app` schema) and
`genui_domain` (seeded sales and inventory demo data). Two ways to get them:

**The dedicated local cluster (what `.env.example` is set up for, port 5433).** A throwaway cluster
under your own account in `~/.genui/pgdata`, no superuser password, never touching a system install:

```bash
pnpm db:local:start               # initdb on first use, then start on :5433 (re-run each session)
PGPORT=5433 pnpm db:setup         # create the genui role + databases, load tables and seed
# later: pnpm db:local:stop
```

**A system Postgres (normally port 5432).** Change both `DATABASE_URL_*` lines in `.env` to `:5432`,
then run plain `pnpm db:setup`. If the superuser needs a password, pass it:
`PGSUPERPASS=... pnpm db:setup` (there is no interactive prompt).

> **The port rule.** `scripts/pg-local.sh` starts the local cluster on **5433**
> (`GENUI_PG_LOCAL_PORT`). `scripts/db-setup.sh` defaults `PGPORT` to **5432**. `.env.example` points
> the URLs at 5433. So for the local cluster always run `PGPORT=5433 pnpm db:setup` (or put
> `PGPORT=5433` in `.env`, which the script sources). Precedence is **command line > `.env` > default**,
> so an explicit `PGPORT=...` on the command line always wins over `.env`; the script prints which source
> each value came from, and `scripts/db-setup.sh --print-target` shows it without connecting.
> Forgetting it sends `db:setup` to whatever is on 5432, and it prints its target (`==> Target Postgres: host:port`) so you can see that before it
> does anything. The server's built-in fallback when `DATABASE_URL_*` is unset is also 5432.

What `pnpm db:setup` does (`scripts/db-setup.sh`), and it is safe to re-run:

1. Creates the `genui` role (or resets its password to `GENUI_PG_PASSWORD`) and creates `genui_loom`
   and `genui_domain` if they do not exist, connecting as `PGSUPERUSER` (default `postgres`).
2. Runs `scripts/app-tables.sql` in `genui_loom`: `CREATE TABLE IF NOT EXISTS` for the foundational
   app tables, and re-upserts the demo users **alice** (all regions) and **bob** (EMEA only).
   Dashboards, checkpoints and the event log are not touched.
3. Runs `scripts/seed-domain.sql` in `genui_domain`: **drops and recreates** the demo tables
   (`orders`, `order_items`, `products`, `warehouses`, `regions`, `inventory_snapshots`) with a
   deterministic 90-day seed. This is the only destructive step, and only to demo data.

The server applies its remaining schema migrations itself at boot.

## Ports and databases

One table for everything a genUI checkout can bind or connect to.

### Ports

| What | Port | Set by | Notes |
|---|---|---|---|
| API, built studio, `/authoring/`, `/p/:token`, `/locales/*` | 8787 | `GENUI_HTTP_PORT` | `pnpm --filter @genui/server start` / `pnpm dev` |
| Internal domain MCP server | 8788 | `GENUI_MCP_PORT` | Loopback only, secret derived from `GENUI_AUTH_SECRET`. Not an external endpoint. |
| MCP Apps server | 8789 | `GENUI_MCP_APPS_PORT` | `0` disables it |
| MCP Apps dev host (`mcp-app-preview.mjs`) | 8790 | `GENUI_MCP_PREVIEW_PORT` | Dev tool only |
| Studio dev server (Vite) | 5173 | `apps/web/vite.config.ts` | Proxies `/api` and `/locales` to :8787 |
| Authoring dev server (Vite) | 5174 | `apps/authoring/vite.config.ts` | Served at `/authoring/` |
| Postgres, dedicated local cluster | 5433 | `GENUI_PG_LOCAL_PORT` | `pnpm db:local:start` |
| Postgres, system install | 5432 | the install | Also the CI service port |
| Integration test server | 18787 / 18788 / 18789 | `TEST_HTTP_PORT` / `TEST_MCP_PORT` / `TEST_MCP_APPS_PORT` | HTTP / internal MCP / MCP Apps |
| e2e server | 18787 / 18788 / 18789 | `E2E_HTTP_PORT` / `E2E_MCP_PORT` / `E2E_MCP_APPS_PORT` | Same defaults as the integration server: do not run both at once without overriding one set |

The test ports are deliberately away from the dev ports, so tests never collide with a dev server on
8787-8789.

### Databases

| Database | Used by | Created and dropped by |
|---|---|---|
| `genui_loom`, `genui_domain` | Your dev server | You (`pnpm db:setup`). **Tests never touch them.** |
| `genui_intl_<pid>_<rand>`, `genui_intd_<pid>_<rand>` | One integration run (loom + app schema, and domain) | The run's global setup creates and drops them; a killed run's leftovers are swept at the next start (dead owner pid) |
| `genui_e2el_<pid>_<rand>`, `genui_e2ed_<pid>_<rand>` | One e2e run | `e2e/lib/scratchDbs.ts`; dropped by global teardown, an exit hook, or the next run's sweep |
| none (unit tests) | Unit runs are DB-free | `apps/server/test/unitDbBackstop.ts` points every database URL at `postgres://invalid.invalid:1/...`, so an accidental DB touch fails with a connection error instead of reaching a real database |

The destructive test helpers (`resetAppTables`, `seedDomainDb`, ...) go through
`apps/server/test/testDbGuard.ts`, which refuses any database that is not a scratch one before
sending a statement. Scratch databases are created on the server named by `TEST_DATABASE_URL_LOOM`
(falling back to `DATABASE_URL_LOOM`, then the `:5433` dev default), using the URL's own role or the
cluster's `postgres` superuser.

## Run the dev server

```bash
pnpm dev               # API server on :8787 and the Vite studio on :5173
pnpm dev:authoring     # optional: the authoring app on :5174 (needs the server on :8787)
pnpm dev:tui           # optional: the terminal studio, against :8787
```

Open <http://localhost:5173>, pick **Alice**, and ask for a dashboard. At boot the server logs the
databases it reached, the LLM mode, the MCP Apps port, and whether the Slack bot is on. If Postgres is
unreachable it exits with `Postgres unreachable at ... Start the local database: pnpm db:local:start`;
if the schema is missing, `Run pnpm db:setup first`.

To serve the built apps from one process instead (what production does):

```bash
pnpm build
pnpm --filter @genui/server start     # http://localhost:8787/ and /authoring/
```

## Tests

Full detail is in [TESTING.md](../TESTING.md). The three layers:

```bash
pnpm test               # unit: hermetic, no DB, no network (builds the libs first)
pnpm test:integration   # real Postgres on its own scratch databases
pnpm test:e2e           # Playwright + Chromium, its own scratch databases and ports
pnpm typecheck && pnpm lint
```

Integration and e2e need the Postgres server up (`pnpm db:local:start`) but not `db:setup`: they make
and drop their own databases. The first e2e run needs `pnpm exec playwright install chromium`. Run
them only when you mean to; they are heavy and share a machine's ports.

## Operator commands

From `apps/server` (the loom database must be reachable):

```bash
pnpm loom:doctor                 # pre-flight: flow graph, verify, timers, wake ownership, keys
pnpm loom:census                 # what is in flight, by age, and whether anything owns it
pnpm loom:recover                # dry run: what a recovery pass WOULD re-drive
pnpm loom:recover -- --apply     # re-drive executions whose lease expired
```

See [operations.md](./operations.md#operator-commands) for how to read them.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `TS2307` on `@genui/shared`, `@genui/client`, `@genui/i18n`; vitest `Failed to resolve entry for package` | The `packages/*` libraries have no `dist/`. Run `pnpm build:libs`, or use `pnpm typecheck` / `pnpm test`, which do. Do not call `pnpm -r typecheck` directly on a fresh checkout. |
| `TS2307` or "Cannot find module" on `@loomwork/...` or `@loomwork/ui-...` | A sibling is unbuilt, or built from a different commit than the pin. Check it out at its pin ([Which commits](#which-commits)), reinstall and rebuild it. After editing sibling source, rebuild that sibling: its tests and genUI's read `dist`, and the source maps point at pre-edit line numbers, so the failure looks mysterious. |
| `pnpm install` cannot resolve `link:../loom-ui/...` | The siblings are not next to the checkout (`../loom`, `../loom-ui`). Note a git worktree must sit beside them too. |
| `Postgres unreachable at localhost:5432` while your cluster runs on 5433 (or the reverse) | Port mismatch between `.env` (`DATABASE_URL_*`) and the server you started. See [the port rule](#postgres). |
| `db:setup` fails to connect, or silently sets up the wrong server | It defaults to :5432. Run `PGPORT=5433 pnpm db:setup` for the local cluster; read the `==> Target Postgres:` line. |
| `db:setup` fails with a password error | Set `PGSUPERPASS` (and `PGSUPERUSER` if it is not `postgres`). |
| `database not ready ... Run pnpm db:setup first` | The role, databases or tables are missing. Run `db:setup` against the same server `.env` points at. |
| `REFUSING TO START: this server cannot open a pre-6.3 database` | The database holds the removed legacy model. See [operations.md](./operations.md#the-pre-63-boot-guard). |
| `MCP Apps port 8789 is already in use` | Another genUI is running, or set `GENUI_MCP_APPS_PORT` (`0` disables it). |
| `EADDRINUSE` on 18787-18789 | An integration and an e2e run (or a stale one) share those defaults. Stop the other, or override `E2E_*` / `TEST_*`. |
| Studio loads but dashboards are blank, `/authoring/` returns 404 | The apps are not built for the single-origin server: `pnpm build`. In dev use Vite (:5173, :5174). |
| Terminal studio shows a one-shot render, no live updates | Node lacks a global `EventSource`. Use `pnpm dev:tui` / `pnpm --filter @genui/tui start`, which pass `--experimental-eventsource`. |

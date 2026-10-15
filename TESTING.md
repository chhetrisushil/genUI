# Testing guide

genUI's test suite is a full pyramid — **unit → integration → browser e2e**, plus a
standalone **synthetic prober**. Two principles run through all of it:

- **Hermetic** — no network, no live model. Generation is served by the
  deterministic `OfflineLlmProvider` (`GENUI_LLM_OFFLINE=1`), and the domain data is
  a fixed seed (`setseed(0.42)`). The same test gives the same result every run.
- **Real where it counts** — integration tests hit real Postgres, the real HTTP
  server, the real MCP JSON-RPC wire, and a real Chromium; they don't mock the parts
  whose behaviour we actually want to verify.

## TL;DR — commands

| Command | What it runs | Needs a DB? |
|---|---|---|
| `pnpm test` | **Unit** tests across all packages (`*.test.ts`) | No |
| `pnpm test:integration` | **Integration** tests (`*.itest.ts`) against real Postgres | Yes (a server; it makes its own databases) |
| `pnpm test:coverage` | Unit tests with a v8 coverage report | No |
| `pnpm test:e2e` | **Playwright** browser journeys (builds web + authoring, boots the server) | Yes (a server; it makes its own databases) |
| `pnpm probe <url>` | **Prober** against a running instance | (the instance's) |
| `pnpm typecheck` / `pnpm lint` | `tsc --noEmit` per package / `biome check .` | No |

Local DB helpers: `pnpm db:local:start` (Postgres 17 on **:5433**) and
`PGPORT=5433 pnpm db:setup` (creates the role + `genui_loom`/`genui_domain`, loads
schema + seed). `pnpm db:local:stop` to tear down. The tests do **not** need `db:setup`: the
integration and e2e runs create their own scratch databases on that server (see "Ports and
databases" below), and the unit run needs no database at all. Fresh checkout? Start with
[docs/getting-started.md](./docs/getting-started.md): the sibling checkouts must be built, and
`pnpm test` / `pnpm typecheck` build the `packages/*` libraries for you (`pnpm build:libs`).

## The layers

### 1. Unit (`*.test.ts` / `*.test.tsx`) — hermetic, no I/O

Pure functions and in-memory integrations with fakes. Run by each package's
`vitest`; DB-touching files are **excluded** (see conventions below). Examples:

- **Logic**: `compose/*`, `dag/executor`, `refine/deterministic`, `surface/agentSurface`
  (fold/routing), `agents/compactObservation`.
- **Security**: `services/access.test.ts` (RBAC ranks + `resolveAccess` with mocked
  stores, incl. the share-token IDOR guard), `http/auth.test.ts` (`tokenOf`, `hashPassword`).
- **Durable flows, in memory**: `flows/run-workflow/*.test.ts`,
  `flows/{hydrate-blueprint,generate-dashboard,refine-dashboard,remap-component,repair-manifest}/flow.test.ts`
  — real loom orchestration with in-memory event/snapshot stores, an offline/stub LLM,
  and faked tool effects (no DB, no live model).
- **Clients**: `packages/client/*` (HTTP client + hydration), `apps/web/src/studio/dashboard-store.ts`, `apps/tui/*`
  (`app.test.tsx` renders the Ink shell with a stub client).
- **tool-watch** flap-guard state machine: `domain/toolWatch.test.ts` (injectable deps).

**Fitness guards** run here too: the 6.3 guards (`app/experience/noLegacyWorld.test.ts`,
`app/experience/legacyReaders.test.ts`, `app/store/legacyGuard.test.ts`) and the documentation guards
(`app/docs/envDocs.test.ts`, `app/docs/docLinks.test.ts`). They are ordinary vitest files, each with a
negative case; the list with owners is [below](#fitness-guards). Biome `nursery/noRestrictedImports`
bans the deleted package names at lint time.

**Unit runs are DB-free by assertion.** The unit config's setup file (`apps/server/test/unitDbBackstop.ts`)
points `DATABASE_URL_LOOM`, `DATABASE_URL_DOMAIN` and both `TEST_DATABASE_URL_*` at
`postgres://invalid.invalid:1/unit_tests_must_not_touch_a_db` before any test imports an app module. A
unit test that accidentally reaches the real store fails with a connection error instead of silently
talking to your `genui_loom`. (`process.loadEnvFile`, used by the store, never overrides a variable
that is already set, so `.env` cannot undo this.)

### 2. Integration (`*.itest.ts`) — real Postgres, real server

Live in `apps/server/test/`. They migrate + seed a real database and exercise the
store, domain tools, MCP wire, and the HTTP API end to end.

- `smoke.itest.ts` — the harness itself (seed + migrate produce the expected data).
- `domain-tools.itest.ts` — each tool against seeded data + **region RBAC**.
- `mcp-contract.itest.ts` — the domain MCP server's JSON-RPC surface.
- `store.itest.ts` — the store modules directly (dashboards, checkpoints, shares, baselines).
- `auth.itest.ts` — token mint → verify → revoke against real `app.users`.
- `api.itest.ts`, `api-matrix.itest.ts` — the HTTP API via a **booted server** (auth,
  generate, refine, checkpoints, comments, publish, admin, ask→agent-surface, RBAC).
- `nonfunctional.itest.ts` — a security/IDOR sweep + a perf smoke.
- `viewer-auth.itest.ts` — per-viewer scoping (NFR3): a scoped token sees only its regions.
- `filters.itest.ts` — filter capture: generation records both levels on the layout,
  hydrating through a captured filter re-scopes exactly the widgets it claims to, and
  a widget-scoped override moves that widget alone while every sibling stays byte-identical.
- `slack-bot.itest.ts` — the Slack bot against the real services with a fake Slack:
  a sentence becomes a published dashboard, a threaded reply refines that one, and
  `list`/`open` never spend a generation.
- `mcp-apps.itest.ts` — genUI served over **MCP Apps**: the extension declaration, the
  pinned `ui://` template, tool/audience visibility, and a render payload that carries
  data but no provider spec (unpublishing stops serving it).

**Opt-in live-LLM check (not hermetic, skipped by default):** `a2ui-live.itest.ts`
verifies the composer *autonomously* picks an owner-registered custom component — the
one thing the deterministic offline provider can't exercise. It needs a real
`GEMINI_API_KEY` (repo `.env`) and boots the server with `startTestServer({ offline:
false })`. Run it explicitly:

```bash
GENUI_LIVE_LLM=1 pnpm --filter @genui/server exec vitest run \
  --config vitest.integration.config.ts test/a2ui-live.itest.ts
# add GENUI_GEMINI_MODEL=gemini-flash-latest if the configured model is overloaded (503)
```

### 3. Browser e2e (`e2e/journeys/*.spec.ts`) — Playwright

22 spec files. `bundle-privacy.spec.ts` scans BOTH production bundles (`apps/web/dist` and
`apps/authoring/dist`) for provider content (guard G-I).

`pnpm test:e2e` is self-contained. `e2e/global-setup.ts` builds the web app (`@genui/web`) and the
authoring app (`@genui/authoring`, whose build also asserts the bundle is browser-clean), so you do not
build first. `e2e/playwright.config.ts` then boots the real server (`e2e/boot-server.ts`) in offline mode
on its **own ports**, `18787` (HTTP), `18788` (internal MCP) and `18789` (MCP Apps), overridable with
`E2E_HTTP_PORT`, `E2E_MCP_PORT` and `E2E_MCP_APPS_PORT`, so it never collides with a dev server on
8787-8789. There are two Playwright projects: `chromium` (every spec but one, against the studio at the
server's origin) and `authoring` (`authoring.spec.ts`, against `/authoring/`).

It also gets its **own scratch databases**: `e2e/lib/scratchDbs.ts` creates a pair
`genui_e2el_<pid>_<rand>` / `genui_e2ed_<pid>_<rand>` (via `apps/server/test/scratchDb.cjs`), points the
server at them, and drops them at the end. The creating process records them in `E2E_SCRATCH_LOOM_URL`,
`E2E_SCRATCH_DOMAIN_URL`, `E2E_SCRATCH_NAMES` and `E2E_SCRATCH_OWNER` (workers inherit the URLs; only the
owner pid drops). Cleanup is layered: global teardown (normal end, failure, SIGINT), a synchronous exit
hook in the creating process, and the next run's sweep (drops every e2e scratch whose owner pid is
dead). Your `genui_loom` / `genui_domain` are never touched.

Drives real Chromium against the built SPA served by the real server on a single
origin (offline, seeded). **Selector-only** — `getByRole`/`getByText`/css pierce the
open shadow DOM every genUI Lit component uses (no `data-testid`).

First run needs the browser: `pnpm exec playwright install chromium`.

- `filters.spec.ts` — the derived filter bar: a plain generated dashboard renders the
  controls its tool schemas imply (schema-ordered enum domain, blank "clear" choice, no
  duplicate window picker), applying one puts it on the next hydrate without navigating,
  and a widget's own filter goes out on that widget's request entry alone.

### 4. Prober (`scripts/prober.mjs`) — synthetic checks

Dependency-free (Node ≥18 `fetch`). Validates a **running** instance: `/api/health`
→ login → list dashboards → (unless `--skip-generate`) a generate round-trip. Exits
`0`/`1`. For post-deploy smoke, uptime polling, or a CI gate.

```bash
pnpm probe http://localhost:8787              # full check (creates a dashboard)
pnpm probe https://genui.example.com --skip-generate   # read-only, safe to poll
```

## The hermetic environment

| Knob | Effect |
|---|---|
| `GENUI_LLM_OFFLINE=1` | Deterministic `OfflineLlmProvider` — no Gemini, no key needed. **Required** for hermetic runs. |
| `TEST_DATABASE_URL_LOOM` / `_DOMAIN` | Tell the integration and e2e runs WHICH SERVER to create its scratch pair on (then `DATABASE_URL_*`, then the `:5433` dev default). The run overrides all four with the scratch URLs; it never uses the named database they point at. |
| `GENUI_LLM_CORPUS=<dir>` | Golden plans the offline provider serves by name (`corpus:<name>`); the e2e config sets it. Unmatched prompts fall through to the canned dashboard. |
| `GENUI_LLM_TIMING=1` | Logs per-model-call latency + thinking tokens (perf investigation). |
| `GENUI_AUTH_MODE=open` (default) | Any known userId logs in with no password — `alice` (all regions) / `bob` (EMEA-only). |

**Seed determinism caveat:** row counts and shape are fixed, but order dates are
`now()`-relative. Assert **relative** windows/counts, never absolute dates.

## Ports and databases

What a test run binds and connects to, so two runs (or a run and your dev server) do not collide. The
full table, with the dev ports, is in [docs/getting-started.md](./docs/getting-started.md#ports-and-databases).

| Run | Ports | Databases |
|---|---|---|
| Unit | none | none (the backstop above) |
| Integration | `18787` / `18788` / `18789` (`TEST_HTTP_PORT`, `TEST_MCP_PORT`, `TEST_MCP_APPS_PORT`) | scratch `genui_intl_<pid>_<rand>` (loom + app schema) and `genui_intd_<pid>_<rand>` (domain) |
| e2e | `18787` / `18788` / `18789` (`E2E_HTTP_PORT`, `E2E_MCP_PORT`, `E2E_MCP_APPS_PORT`) | scratch `genui_e2el_*` / `genui_e2ed_*` |
| Dev server | `8787` / `8788` / `8789`, Vite `5173` / `5174` | `genui_loom` / `genui_domain` (never used by a test) |

Integration and e2e share the `18787-18789` defaults, so do not run both at once without overriding one
set. Scratch databases are created on the Postgres server named by `TEST_DATABASE_URL_LOOM`, then
`DATABASE_URL_LOOM`, then the `:5433` dev default, using the URL's own role or the cluster's `postgres`
superuser; a SIGKILL'd run's leftovers are swept by dead owner pid at the next start.

## Conventions

- **`*.test.ts` = unit**, run by `pnpm test`. Must be hermetic (no DB, no network).
- **`*.itest.ts` = integration**, run by `pnpm test:integration`. The default unit
  config **excludes** `**/*.itest.ts` (`apps/server/vitest.config.ts`); the integration
  config **includes only** them, serially (`vitest.integration.config.ts`).
- Reusable harnesses live in `apps/server/test/` (see below); tests co-locate with the
  code they cover (`app/**`) or sit in `apps/server/test/` when they need a harness.

## Harnesses (reuse these)

| Harness | File | Use it for |
|---|---|---|
| **Test DB** | `apps/server/test/db.ts` | `seedDomainDb()`, `migrateLoomDb()` (loom+app schema, seeded alice/bob), `resetAppTables()`. |
| **In-memory loom** | `apps/server/test/loomHarness.ts` | `buildHarness({ flows, registerEffects })`, `fakeMcpInvoke(rawByTool)`, `runFlow(...)` — drive a durable flow with no DB/model. |
| **Compose fixtures** | `apps/server/test/fixtures.ts` | `offlineComposeEffects` (offline LLM + faked MCP + real sandbox) + `offlineTools()` for the generate/refine/remap/repair flows. |
| **Booted server** | `apps/server/test/server.ts` | `startTestServer()` → `{ baseUrl, close }`; `login(baseUrl, userId)`, `apiClient(baseUrl, token)`. |
| **e2e** | `e2e/playwright.config.ts`, `e2e/helpers.ts` | `loginAndGenerate(page, /Alice/)` and the single-origin webServer setup. |
| **Prober** | `scripts/prober.mjs` | Ops smoke against any URL. |

## Adding a test

**A pure unit** — co-locate `foo.test.ts` next to `foo.ts`; import and assert. If the
code has a hard dependency, add a small DI seam (e.g. `memoizeRegions(fetch, ttl)`,
`runScan(deps)`) and inject a fake — cleaner than mocking modules.

**A flow test** — reuse `loomHarness`:

```ts
const h = buildHarness({ flows: [MyFlow], registerEffects: fakeMcpInvoke({ "sales.summary": RAW }) });
const { output } = await runFlow<MyOutput>(h, MyFlow, input);
```

**An API test** (`*.itest.ts`) — reuse the booted server:

```ts
const s = await startTestServer();              // in beforeAll
const alice = apiClient(s.baseUrl, await login(s.baseUrl, "alice"));
const out = await alice.json("POST", "/api/generate", { prompt: "x", requestId: "t" });
// afterAll: await s.close();
```

Offline caveat: tool-calling **agent/ask** flows return a graceful *stub* offline
(no real analysis) — assert the stub, not tool output.

**A store/domain-tool test** (`*.itest.ts`) — `const pool = await seedDomainDb()` /
`migrateLoomDb()`, call the function, assert; `await pool.end()` in `afterAll`.

**An e2e journey** — add `e2e/journeys/<name>.spec.ts`; reuse `loginAndGenerate`;
prefer role/text selectors; `page.locator("widget-frame")` for the canvas.

## CI

`.github/workflows/ci.yml` is ONE job (`build-test`): typecheck → biome → i18n:check → unit
(`GENUI_VERIFY_STRICT=1`) → `loom:doctor` → integration (includes `legacyHashCensus`, G-H runtime) →
build → e2e. Every guard above runs inside it; there is no separate guard workflow. It runs once per
READY PR (open PRs as drafts). It is hermetic (`GENUI_LLM_OFFLINE=1`, a Postgres service).

**One-time setup** (account-level, required before CI can run):

1. Clear any GitHub **Actions billing / spending-limit** block.
2. Add a repo/org secret **`LOOM_REPO_TOKEN`** (read access to `chhetrisushil/loom`).
   genUI consumes loom via filesystem `link:`, so CI checks out loom as a sibling and
   builds it before installing genUI.

## Gotchas

- **loom is a sibling checkout** (`../../../loom`). Local runs use your on-disk loom;
  CI checks it out + builds it (needs `LOOM_REPO_TOKEN`).
- **PGPORT mismatch**: `db-setup.sh` defaults to `:5432`, but the local cluster runs
  on `:5433` — run `PGPORT=5433 pnpm db:setup` (it prints the `host:port` it targets). `.env.example`
  points the URLs at `:5433`.
- **Integration runs use their own scratch databases.** `vitest.integration.config.ts`'s globalSetup
  (`test/integrationGlobalSetup.ts`) creates `genui_intl_<pid>_<rand>` (loom + app schema) and
  `genui_intd_<pid>_<rand>` (domain) with `test/scratchDb.cjs`, points every URL at them, and drops them
  at the end; a SIGKILL'd run is swept by dead pid at the next start. Your dev `genui_loom` /
  `genui_domain` are never touched: `resetAppTables`, `seedDomainDb`, `bootstrapLoomDb` and
  `dropLegacyObjectsForTest` all go through `test/testDbGuard.ts`, which refuses any database that is not a
  scratch one (before sending a single statement). The server must be up (`pnpm db:local:start`).
- **e2e is selector-only by design** — brittle to copy/markup changes. Prefer
  role/text; keep any nested-shadow paths in one place.

## Fitness guards

Plain vitest files in the ordinary `pnpm test` (no extra CI job), plus one e2e spec and one lint
rule. Each ships a negative case proving it fires. Where they live:

| Guard | What it holds | Where |
|---|---|---|
| G-A | no declaration of the legacy model (`Blueprint`, `LayoutNode`, `PublicLayout*`, `*ExecutionManifest`, `Legacy*`...) anywhere; `store/migrations/` does not exist | `apps/server/app/experience/noLegacyWorld.test.ts` |
| G-B | `packages/{ui-sdk,widgets-lit,renderer-terminal}` absent, no dependency, no lockfile entry | same |
| G-C / G-D | no `gx-*` element defined or drawn; no e2e spec selects one (`--gx-*` tokens and `data-gx-*` are the theming contract and stay legal) | same |
| G-F / G-F2 | no import of a deleted package or deleted shared symbol; nothing imports the deleted `store/migrations/**`; the boot guard runs before the schema migrations | same; Biome `nursery/noRestrictedImports` (`biome.json`) duplicates the package ban at lint time |
| G-G | only the boot guard (`legacyGuard.ts`, 2 hits) names a legacy checkpoint column | `apps/server/app/experience/legacyReaders.test.ts` |
| G-H | no `v_` hash minted or recognised by live code; none survive the authoring routes (`assertNoLegacyHashes` in the `afterAll` of `authoring.itest.ts` and `api-matrix.itest.ts`); the CHECK constraints reject them (database) | `noLegacyWorld.test.ts`, `apps/server/test/legacyHashCensus.ts`, `store/newHashChecks.ts` |
| G-I | no provider content in `apps/web/dist` or `apps/authoring/dist` | `e2e/journeys/bundle-privacy.spec.ts` (+ `apps/authoring/scripts/assert-build.mjs` at build) |
| G-J | the pre-6.3 boot guard refuses a database holding a legacy object | `apps/server/app/store/legacyGuard.test.ts`, `apps/server/test/legacy-guard.itest.ts` |
| G-K | every environment variable the code reads is a row of `docs/configuration.md` (or in the test's explicit allowlist); every documented variable is mentioned by code; every `file:line` citation in the doc still points at the variable | `apps/server/app/docs/envDocs.test.ts` |
| G-L | every relative link (and `#fragment`) in the README, TESTING.md, `docs/**`, and the app and package READMEs resolves | `apps/server/app/docs/docLinks.test.ts` |

When you add an environment variable, add its row to `docs/configuration.md` and a commented line to
`.env.example`; G-K fails otherwise.

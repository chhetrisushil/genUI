# Configuration reference

Every environment variable genUI reads, grouped like `.env.example`. The server loads the
repo-root `.env` at boot (`apps/server/app/store/db.ts`, Node `process.loadEnvFile`); a variable
already present in the process environment wins over the file. Copy `.env.example` to `.env`
and edit; `.env` is git-ignored and must never be committed or pasted into logs.

**Quote values that contain special characters.** Two different parsers read `.env`: the server uses
Node's `process.loadEnvFile`, and `scripts/db-setup.sh` runs it through bash `source`. They disagree on
anything beyond plain `KEY=value`. Wrap a value in quotes (`KEY="a value"`) if it contains a space,
`$`, `;`, `&`, `(`, `)` or an inline `#`. Unquoted, bash splits or executes the part after the special
character (or expands the `$`), while Node may keep or drop it, so the same file yields different
values in the server and the script. Passwords and tokens are the usual offenders. Prefer secrets
without those characters.

How to read the tables:

- **Default** is what the code uses when the variable is unset or empty.
- **Prod** says whether a production deployment should set it: `required` (the server refuses to
  start, or silently degrades, without it), `recommended`, or `no`.
- **Secret** marks values that are credentials. Keep them in a secret manager, not in the repo.
- **Read at** is the file(s) where the code reads the variable (relative to the repo root). Files only, no line
  numbers: those rot on every unrelated edit. A test fails if a cited file is gone or no longer
  mentions the variable.

A fitness test (`apps/server/app/docs/envDocs.test.ts`) fails when code reads an environment
variable that is not listed here, and when a variable listed here is not read by any code. Add a
row to the right table when you add a variable.

## Contents

- [LLM (Gemini)](#llm-gemini)
- [Execution envelope (budget, rate limit, spawn, kill switch)](#execution-envelope-budget-rate-limit-spawn-kill-switch)
- [Postgres](#postgres)
- [Authentication and secrets](#authentication-and-secrets)
- [Runtime](#runtime)
- [Clustering and the orphan sweep](#clustering-and-the-orphan-sweep)
- [Ports and the internal MCP server](#ports-and-the-internal-mcp-server)
- [MCP Apps](#mcp-apps)
- [Slack bot](#slack-bot)
- [Localization](#localization)
- [Client tools](#client-tools)
- [Database setup scripts](#database-setup-scripts)
- [Test, e2e and CI only](#test-e2e-and-ci-only)
- [Ambient variables](#ambient-variables)

## LLM (Gemini)

With no key (or `GENUI_LLM_OFFLINE=1`) genUI runs the deterministic offline provider and says so at
boot (`LLM: OFFLINE fallback ...`). A live key also falls back to offline on a quota or outage
error.

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `GEMINI_API_KEY` | empty | recommended | yes | Gemini API key. Empty means offline mode. | `apps/server/app/llm/provider.ts` |
| `GOOGLE_API_KEY` | empty | no | yes | Fallback key name, used only when `GEMINI_API_KEY` is empty. | `apps/server/app/llm/provider.ts` |
| `GENUI_GEMINI_MODEL` | `gemini-2.5-flash` | no | no | Model id for generation and refinement. | `apps/server/app/llm/provider.ts` |
| `GENUI_GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com` | no | no | Point at a mock or proxy instead of the real API. A non-default URL disables media-model capability detection. | `apps/server/app/llm/provider.ts` |
| `GENUI_LLM_OFFLINE` | unset | no | no | `1` forces the deterministic offline provider (no Gemini calls, no key needed). Required for hermetic tests. | `apps/server/app/wiring.ts` |
| `GENUI_LLM_TIMEOUT_MS` | `60000` | no | no | Per-request timeout for a Gemini call, ms. | `apps/server/app/llm/provider.ts` |
| `GENUI_GEMINI_THINKING_BUDGET` | `512` | no | no | Thinking-token budget for compose and refine calls. | `apps/server/app/wiring.ts` |
| `GENUI_AGENT_THINKING_BUDGET` | `2048` | no | no | Thinking-token budget for the data-analyst agent. | `apps/server/app/wiring.ts` |
| `GENUI_AGENT_LLM_TIMEOUT_MS` | `30000` | no | no | Per-request timeout for the agent's model calls, ms. | `apps/server/app/wiring.ts` |
| `GENUI_AGENT_MAX_ITERATIONS` | `5` | no | no | Cap on the agent's ReAct iterations per question. | `apps/server/app/agents/loop.ts` |
| `GENUI_LLM_STEP_TOKEN_BUDGET` | `20000` | no | no | Mid-flight token ceiling for one LLM step (K8.4); a breach emits `QUOTA_EXCEEDED` and throws. | `apps/server/app/llm/effects.ts` |
| `GENUI_LLM_STREAM` | unset (`.env.example` sets `1`) | no | no | `1` consumes Gemini's SSE stream so the step budget is enforceable mid-generation. Same outcome as the whole-body call. | `apps/server/app/config.ts`, `apps/server/app/llm/effects.ts` |
| `GENUI_LLM_TIMING` | unset | no | no | `1` logs per-model-call latency and thinking tokens. | `apps/server/app/llm/provider.ts` |
| `GENUI_VERIFY_STRICT` | unset | no | no | `1` makes loom's pre-flight verify findings fatal. CI sets it; a running server should not. | `apps/server/app/config.ts` |

## Execution envelope (budget, rate limit, spawn, kill switch)

Bounds on what a runaway run can cost, built on loom's `execution.envelope`
(`apps/server/app/envelope.ts` holds the sizing reasoning; `middleware.ts` shows where each piece sits
in the effect chain). Every refusal **fails the step with a plain message** and is never retried or
degraded to the offline provider. `0` turns a bound off. A value that is not a number >= 0 stops the
server at boot, naming the variable. `security.strict` is deliberately not enabled (it also requires an
execution authorizer, which genUI does not have). Operating the kill switch: see
[operations.md](./operations.md#the-kill-switch-and-the-envelope).

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `GENUI_BUDGET_MAX_TOKENS` | `400000` | no | no | Tokens (input + output as the provider reports them) one **execution** may spend before its NEXT model call is refused (`QuotaExceededError`). Admission control, so the call that crosses it completes. It covers generate, refine and repair (the planner's calls, metered by a genUI counter because loom's budget cannot see them) and the agent's turns (metered by loom). The default is over twice the heaviest legitimate run (about 6 planner calls, or 5 agent turns). **It is per execution, not per request**: each capability child is its own execution with a fresh allowance and loom cannot make a child inherit its parent's remainder, so one run-workflow request (up to 20 steps) is bounded by 20 x this value. Planner spend is counted in memory and restarts from zero if the process restarts mid-run. | `apps/server/app/envelope.ts` |
| `GENUI_LLM_RATE_BURST` | `30` | no | no | Bucket size of the model-request limit (generate, refine, repair, reshape, the agent's model call; other effects are never limited). Whole number. Off when the offline provider is serving. **Per process**: N replicas hold N buckets and together allow N times the rate. It counts requests reaching the model effect, loom's retry attempts included, but **not** the provider's own internal 429/503 backoff re-requests, so real upstream requests can exceed it. | `apps/server/app/envelope.ts` |
| `GENUI_LLM_RATE_PER_MINUTE` | `60` | no | no | Sustained refill of that bucket, requests per minute (fractions allowed). It is a brake, not a daily quota. **Gemini free tier is 20 requests per day per model**: `GENUI_LLM_RATE_BURST=15` with `GENUI_LLM_RATE_PER_MINUTE=0.014` makes one process refuse about when Google would, assuming one replica and no provider retries. | `apps/server/app/envelope.ts` |
| `GENUI_SPAWN_MAX_DEPTH` | `2` | no | no | Deepest capability child the child supervisor will start (root = 0, a capability child = 1). A deeper child is never started and its parent's step fails. | `apps/server/app/envelope.ts` |
| `GENUI_SPAWN_MAX_FANOUT` | `8` | no | no | Most children one parallel group may start. run-workflow spawns one at a time today, so this is a ceiling for future use. | `apps/server/app/envelope.ts` |
| `GENUI_KILLSWITCH_TTL_MS` | `2000` | no | no | How long a replica trusts its cached kill-switch flags before re-reading `app.kill_switch`. A stop reaches the other replicas within this. | `apps/server/app/killSwitch.ts` |

## Postgres

genUI uses two databases: `genui_loom` (loom's durable event log plus the `app` schema) and
`genui_domain` (the seeded sales and inventory demo data the MCP tools query). The local cluster
from `pnpm db:local:start` listens on **5433**; a system Postgres is normally on 5432. See
[getting-started.md](./getting-started.md#postgres).

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `DATABASE_URL_LOOM` | `postgres://genui:genui_dev_password@localhost:5432/genui_loom` | required | yes (password) | Connection string for the loom and app database. The built-in fallback is port **5432**; `.env.example` sets 5433 for the local cluster. | `apps/server/app/store/db.ts` |
| `DATABASE_URL_DOMAIN` | `postgres://genui:genui_dev_password@localhost:5432/genui_domain` | required | yes (password) | Connection string for the demo domain database. | `apps/server/app/store/db.ts` |
| `GENUI_PG_PASSWORD` | `genui_dev_password` | required (change it) | yes | Password `db:setup` gives the `genui` role. Keep it consistent with the URLs above. | `scripts/db-setup.sh` |

## Authentication and secrets

All three secrets fall back to an ephemeral per-boot random value when unset (with a warning), which
is fine for one dev process and wrong for production or a fleet. A value shorter than 16 characters
counts as unset. What rotating each one invalidates is in
[operations.md](./operations.md#secrets-and-rotation).

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `GENUI_AUTH_SECRET` | ephemeral per boot | **required** (server refuses to start under `NODE_ENV=production` without >= 16 chars) | yes | HMAC key for bearer tokens, hydration handle revisions, the loom-ui placeholder alias key, and the internal domain-MCP secret. Must be identical on every replica. | `apps/server/app/http/auth.ts` |
| `GENUI_AUTH_TTL_SECONDS` | `43200` (12 h) | no | no | Bearer token lifetime. | `apps/server/app/http/auth.ts` |
| `GENUI_AUTH_LOGIN_CONCURRENCY` | `4` | no | no | Password mode: the most scrypt login hashes running at once, across all callers (the libuv threadpool default). Beyond it, attempts queue. | `apps/server/app/http/auth.ts` |
| `GENUI_AUTH_LOGIN_QUEUE` | `16` | no | no | Password mode: how many login attempts may wait for a hashing slot. A further attempt gets an immediate 429 with the same body for every user. Not a substitute for a per-IP / per-user limit at the proxy. | `apps/server/app/http/auth.ts` |
| `GENUI_AUTH_MODE` | `open` | `password` (or your own IdP behind `verifyCredential()`) | no | `open`: any known user id logs in with no password (dev and demo). `password`: login verifies a per-user scrypt hash, and the bundled studio, authoring and terminal UIs show a user + password sign-in (they read the mode from the public `GET /api/auth/mode`, which returns only `{authMode}`). A failed login is one 401 for an unknown user, no password set, or a wrong password, and costs one scrypt run in every case. Login hashing runs on the libuv threadpool (never blocks the event loop) behind a global admission gate (`GENUI_AUTH_LOGIN_CONCURRENCY`, `GENUI_AUTH_LOGIN_QUEUE`): when full, `POST /api/auth/login` answers an identical 429 whatever the user id. There is still no per-user or per-IP rate limit or lockout: see [operations.md](./operations.md#production-checklist). | `apps/server/app/http/auth.ts` |
| `GENUI_BOOTSTRAP_ADMIN` | unset | password mode, first boot | yes | `userId:password` seeded at boot so an admin exists to set the others' passwords. Applied only if that user has no password yet. | `apps/server/app/http/auth.ts` |
| `GENUI_ADMIN_USERS` | `alice` | required (set it) | no | Comma-separated user ids allowed to call the `/api/admin/*` operations hooks. | `apps/server/app/http/auth.ts` |
| `GENUI_APPROVAL_SECRET` | ephemeral per boot | recommended | yes | HMAC key for the grant that authenticates the resume settling an approval gate (K12.2); the grant is bound to the execution, the park and the review digest. | `apps/server/app/human/approvalGrant.ts` |
| `GENUI_DELEGATION_SECRET` | ephemeral per boot | required (`NODE_ENV=production` refuses to start without it, >= 16 chars) | yes | HMAC key for the delegated capability grants a child execution carries (K12.4). A child that outlives a restart restores its grants from a ref MACed under it, so it must be stable across restarts and equal on every replica, and on any `loom:recover` run (see [operations.md](./operations.md#production-checklist)). | `apps/server/app/capabilities/authz.ts` |
| `GENUI_ALLOW_SELF_APPROVAL` | unset (rule on) | no | no | `1` switches the two-person approval rule off (single-user and dev installs). Read once at boot; logged as a warning. | `apps/server/app/services/approvalPolicy.ts` |
| `GENUI_RBAC_TTL_MS` | `5000` | no | no | Cache lifetime of a user's allowed-regions lookup, ms. | `apps/server/app/store/users.ts` |

## Runtime

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `NODE_ENV` | unset | set `production` | no | `production` makes `GENUI_AUTH_SECRET` and `GENUI_DELEGATION_SECRET` mandatory and requires the loom-ui placeholder key. `test` is used by the test seam in `apps/server/app/services/approvalPolicy.ts`. | `apps/server/app/http/auth.ts`, `apps/server/app/capabilities/authz.ts`, `apps/server/app/services/experience.ts`, `apps/server/app/services/approvalPolicy.ts` |
| `GENUI_SANDBOX_WORKERS` | `min(4, cpus - 1)`, at least 1 | no | no | Worker threads for the QuickJS sandbox that runs script-reshaped widgets. `0` evaluates in-process (escape hatch). Anything but a non-negative integer aborts boot. | `apps/server/app/wiring.ts` |
| `GENUI_PROFILE` | `1` | no | no | `0` removes the request profiling wrappers entirely. | `apps/server/app/profile.ts` |

## Clustering and the orphan sweep

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `GENUI_CLUSTER` | unset | required with 2+ replicas | no | `1` fans SSE events, generation progress and token revocations over Postgres LISTEN/NOTIFY and single-fires the tool-watch scan. Needs a shared `GENUI_AUTH_SECRET`. | `apps/server/app/main.ts` |
| `GENUI_ORPHAN_SWEEP` | on | no | no | `0` disables the boot-time cancel of runs a dead process left `running`. | `apps/server/app/main.ts` |
| `GENUI_ORPHAN_STALE_MS` | `900000` (15 min) | no | no | Clustered only: a run with NO heartbeat lease and no event for this long is orphaned. A live lease vetoes it; an expired lease cancels it at once, regardless of this. | `apps/server/app/main.ts` |
| `GENUI_ORPHAN_SWEEP_MS` | `600000` (10 min) | no | no | Clustered only: how often the sweep re-runs. `0` means boot only. | `apps/server/app/main.ts` |

## Log retention

**Do not enable retention on a large existing log** until loom's `LogLifecycle.emitLifecycleFact` (`packages/workflow-runtime/src/LogLifecycle.ts`) reads the tip of the `__loom_lifecycle__` stream instead of the whole stream. Today it runs `eventStore.read("__loom_lifecycle__")` (an unbounded `SELECT`) on every deletion to compute the next sequence, and that stream is never pruned, so deletion *k* reads *k-1* rows: the cost of each deletion grows with the total ever deleted. genUI contains it with `GENUI_RETENTION_MAX_PER_PASS`, not fixes it.

Off unless `GENUI_RETENTION_TTL` is set. See [operations.md](./operations.md#log-retention) for what it deletes, what it never deletes, and how to preview it.

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `GENUI_RETENTION_TTL` | unset (retention off) | decide | no | How long a finished execution stays in the loom event log before the retention sweep deletes it, e.g. `90d`, `36h`, or milliseconds. `off` or empty disables. At least `1h`; anything unparseable aborts boot. Approval evidence and runs a parent is still parked on are never deleted. | `apps/server/app/retention.ts`, `apps/server/scripts/retention.ts` |
| `GENUI_RETENTION_MAX_PER_PASS` | `500` | no | no | HARD cap on executions deleted in one pass (integer, at least `1`); the pass stops and the next one continues. Deliberately small: each deletion's cost grows with the total ever deleted (see the warning above). Also settable per run as `pnpm loom:retention -- --max N`. | `apps/server/app/retention.ts`, `apps/server/scripts/retention.ts` |
| `GENUI_RETENTION_SWEEP_MS` | `21600000` (6 h) | no | no | How often the server's retention sweep runs (first pass 5 minutes after boot); each pass examines at most 5000 executions and resumes from a saved cursor. `0` means one pass after boot only; otherwise at least `60000`. One process at a time runs it (Postgres advisory lock, single node included). | `apps/server/app/retention.ts` |
| `LOOM_NO_AUTOSTART` | set by the script | no | no | `pnpm loom:retention` sets it to `1` before loading the app composition, so inspecting the composition does not start its timer service. loom's own variable; do not set it on the server. | `apps/server/scripts/retention.ts` |

## Ports and the internal MCP server

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `GENUI_HTTP_PORT` | `8787` | no | no | API, studio, `/authoring/`, `/p/:token` and `/locales/*`. | `apps/server/app/wiring.ts` |
| `GENUI_MCP_PORT` | `8788` | no | no | The internal domain MCP server (loopback, secret derived from `GENUI_AUTH_SECRET`). Not for external clients. | `apps/server/app/wiring.ts` |
| `GENUI_MCP_HOST` | `127.0.0.1` | no | no | Interface the internal MCP server binds and the in-process client dials. A non-loopback value logs a warning. | `apps/server/app/wiring.ts` |

## MCP Apps

genUI served into an AI chat (Claude, Copilot, Goose). See [user-guide.md](./user-guide.md#mcp-apps).

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `GENUI_MCP_APPS_PORT` | `8789` | no | no | Port of the outbound MCP Apps server. `0` disables it. | `apps/server/app/wiring.ts` |
| `GENUI_MCP_APPS_TOKEN` | unset | required if the port is reachable | yes | Bearer token every MCP request must carry; also accepted in the URL path `/t/<token>`. Unset means **unauthenticated**: loopback only. | `apps/server/app/wiring.ts` |
| `GENUI_MCP_APPS_PRINCIPAL` | unset | recommended | no | genUI user that `genui_list_dashboards` is scoped to and `genui_generate_dashboard` runs as. Unset: those two tools refuse. | `apps/server/app/wiring.ts` |
| `GENUI_MCP_APPS_TEMPLATE_PIN` | unset | recommended | no | Reviewed `ui://` template pin (`fnv1a64:...`, logged at boot). Set it and an unreviewed template edit refuses to serve. | `apps/server/app/wiring.ts` |
| `GENUI_MCP_APPS_APP_PATH` | `/app` | no | no | Path of the MCP Apps app channel. | `apps/server/app/wiring.ts` |
| `GENUI_MCP_APPS_PROTOCOL_VERSION` | `2026-01-26` | no | no | MCP Apps protocol version advertised. | `apps/server/app/wiring.ts` |

## Slack bot

Off unless both tokens are set. See [user-guide.md](./user-guide.md#the-slack-bot).

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `SLACK_BOT_TOKEN` | unset | to enable | yes | Bot User OAuth Token (`xoxb-...`). | `apps/server/app/wiring.ts` |
| `SLACK_APP_TOKEN` | unset | to enable | yes | App-Level Token (`xapp-...`, `connections:write`) for Socket Mode. | `apps/server/app/wiring.ts` |
| `GENUI_SLACK_PRINCIPAL` | unset | to enable | no | genUI user the bot builds as. With a bot token but no principal the bot does not start. | `apps/server/app/wiring.ts` |
| `GENUI_PUBLIC_ORIGIN` | unset | recommended | no | Public origin used for the "Open live dashboard" button; omitted means no button. | `apps/server/app/wiring.ts` |
| `GENUI_SLACK_LOCALE` | server locale | no | no | Locale the bot's own copy is rendered in. | `apps/server/app/slack/i18n.ts` |
| `GENUI_SLACK_PREVIEW_PNG` | `/tmp/genui-slack-preview.png` | no | no | Output path of `apps/server/bin/slack-preview.mjs`. | `apps/server/bin/slack-preview.mjs` |

## Localization

See [locales/README.md](../locales/README.md) and [localizing-generated-ui.org](./localizing-generated-ui.org).

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `GENUI_LOCALES` | empty | no | no | Comma-separated extra locale tags offered before a catalogue file exists (chrome falls back to English string by string). | `apps/server/app/i18n.ts` |
| `GENUI_LOCALES_DIR` | `<repo root>/locales` | no | no | Directory the catalogues are read from and served out of `/locales/*`. | `packages/i18n/src/node.ts` |
| `GENUI_LOCALE` | `LC_ALL`, `LC_MESSAGES`, `LANG` | no | no | Forces a command-line process (terminal studio, scripts) into one language. | `packages/i18n/src/node.ts` |
| `GENUI_MCP_LOCALE` | server locale | no | no | Locale of the MCP server's tool text. | `apps/server/app/mcp/resolve.ts` |

## Client tools

Read by the command-line tools, not by the server.

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `GENUI_MCP_APPS_URL` | `http://localhost:8789` | no | no | MCP Apps server the stdio bridge and the preview hosts talk to. | `apps/server/bin/mcp-stdio.mjs` |
| `GENUI_MCP_APPS_TIMEOUT_MS` | `120000` | no | no | Per-request timeout of the stdio bridge. | `apps/server/bin/mcp-stdio.mjs` |
| `GENUI_MCP_APPS_DEBUG` | unset | no | no | `1` logs full message bodies in the stdio bridge instead of one compact line. | `apps/server/bin/mcp-stdio.mjs` |
| `GENUI_MCP_PREVIEW_PORT` | `8790` | no | no | Port of the MCP Apps dev host (`apps/server/bin/mcp-app-preview.mjs`). | `apps/server/bin/mcp-app-preview.mjs` |
| `GENUI_BASE_URL` | `http://localhost:8787` | no | no | Server the terminal studio talks to (`--base` overrides). | `apps/tui/src/cli.tsx` |
| `GENUI_USER` | unset | no | no | User the terminal studio signs in as (`--user` overrides); unset shows a picker. | `apps/tui/src/cli.tsx` |
| `GENUI_DASHBOARD` | unset | no | no | Dashboard the terminal studio opens. | `apps/tui/src/cli.tsx` |
| `PROBE_URL` | `http://localhost:8787` | no | no | Target of `scripts/prober.mjs` (the first argument overrides). | `scripts/prober.mjs` |
| `PROBE_USER` | `alice` | no | no | User the prober signs in as. | `scripts/prober.mjs` |
| `PROBE_TIMEOUT_MS` | `15000` | no | no | Per-request prober timeout. | `scripts/prober.mjs` |

## Database setup scripts

Read by `scripts/db-setup.sh` and `scripts/pg-local.sh` only (the server never reads them).
`db-setup.sh` sources `.env`, so you can put these there. **Precedence for `PGHOST`, `PGPORT`,
`PGSUPERUSER` and `PGSUPERPASS`: the command line beats `.env`, which beats the default.**
`PGPORT=5432 pnpm db:setup` hits 5432 even if `.env` says 5433. The script prints the resolved target and
where each value came from (never the password) before it does anything, and
`scripts/db-setup.sh --print-target` (an argument, deliberately not an env var, so `.env` cannot change it) prints that and exits without connecting. The
script re-seeds the demo domain tables, so check that line. (Other variables in `.env`, such as
`GENUI_PG_PASSWORD`, are simply sourced.) Covered by `apps/server/app/docs/dbSetupPrecedence.test.ts`.

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `PGHOST` | `localhost` | no | no | Host `db:setup` connects to. | `scripts/db-setup.sh` |
| `PGPORT` | `5432` | no | no | Port `db:setup` connects to. Use `5433` for the local cluster. | `scripts/db-setup.sh` |
| `PGBIN` | `/Library/PostgreSQL/17/bin`, else the directory of `psql` / `pg_ctl` on `PATH` | no | no | Directory of the Postgres client and server binaries. | `scripts/db-setup.sh`, `scripts/pg-local.sh` |
| `PGSUPERUSER` | `postgres` | no | no | Superuser `db:setup` creates the role and databases as. | `scripts/db-setup.sh` |
| `PGSUPERPASS` | empty | no | yes | Password for that superuser. Empty is right for the trust-auth local cluster; there is no interactive prompt. | `scripts/db-setup.sh` |
| `GENUI_PGDATA` | `$HOME/.genui/pgdata` | no | no | Data directory of the dedicated local cluster. | `scripts/pg-local.sh` |
| `GENUI_PG_LOCAL_PORT` | `5433` | no | no | Port the dedicated local cluster listens on. | `scripts/pg-local.sh` |

## Test, e2e and CI only

Never set these in production. See [TESTING.md](../TESTING.md) and the
[ports and databases table](./getting-started.md#ports-and-databases).

| Variable | Default | Prod | Secret | What it does | Read at |
|---|---|---|---|---|---|
| `TEST_DATABASE_URL_LOOM` | unset | no | yes (password) | Server on which the integration and e2e runs create their scratch pair (then `DATABASE_URL_*`, then the `:5433` dev default). Runs never use the named database itself. | `apps/server/test/db.ts`, `apps/server/test/scratchDb.cjs` |
| `TEST_DATABASE_URL_DOMAIN` | unset | no | yes (password) | Same, for the domain database. | `apps/server/test/db.ts` |
| `GENUI_LLM_CORPUS` | unset | no | no | Directory of golden plans the offline provider serves by name (`corpus:<name>`). | `apps/server/app/llm/corpus.ts` |
| `GENUI_UPDATE_GOLDEN` | unset | no | no | `1` rewrites the planner golden file. A diff there is a behaviour change. | `apps/server/app/planner/planEquivalence.test.ts` |
| `GENUI_LIVE_LLM` | unset | no | no | `1` enables the opt-in live-Gemini integration test (needs a real key). | `apps/server/test/a2ui-live.itest.ts` |
| `GENUI_E2E` | unset | no | no | Set by `e2e/boot-server.ts` to mark a test context for the destructive-helper guard. | `e2e/boot-server.ts`, `apps/server/test/testDbGuard.ts` |
| `TEST_HTTP_PORT` | `18787` | no | no | HTTP port of the integration test server. | `apps/server/test/server.ts` |
| `TEST_MCP_PORT` | `18788` | no | no | Internal MCP port of the integration test server. | `apps/server/test/server.ts` |
| `TEST_MCP_APPS_PORT` | `18789` | no | no | MCP Apps port of the integration test server. | `apps/server/test/server.ts` |
| `E2E_HTTP_PORT` | `18787` | no | no | HTTP port of the e2e server. | `e2e/playwright.config.ts` |
| `E2E_MCP_PORT` | `18788` | no | no | Internal MCP port of the e2e server. | `e2e/playwright.config.ts` |
| `E2E_MCP_APPS_PORT` | `18789` | no | no | MCP Apps port of the e2e server. | `e2e/playwright.config.ts` |
| `E2E_SCRATCH_LOOM_URL` | set by the run | no | yes (password) | The e2e run's scratch loom database URL; workers inherit it. Do not set by hand. | `e2e/lib/scratchDbs.ts` |
| `E2E_SCRATCH_DOMAIN_URL` | set by the run | no | yes (password) | The e2e run's scratch domain database URL. | `e2e/lib/scratchDbs.ts` |
| `E2E_SCRATCH_NAMES` | set by the run | no | no | `loom,domain` names the creating process drops at the end. | `e2e/lib/scratchDbs.ts` |
| `E2E_SCRATCH_OWNER` | set by the run | no | no | Pid of the Playwright main process that owns the scratch pair. | `e2e/lib/scratchDbs.ts` |

## Ambient variables

Set by the shell, Node or the test runner, not configuration. They are read in a few places and
listed here only so the fitness test can tell them from real settings.

| Variable | Read for | Read at |
|---|---|---|
| `HOME` | default data directory of the local cluster | `scripts/pg-local.sh` |
| `VITEST` | the test-context check of the destructive-helper guard | `apps/server/test/testDbGuard.ts` |
| `LC_ALL`, `LC_MESSAGES`, `LANG` | the locale of command-line processes when `GENUI_LOCALE` is unset | `packages/i18n/src/node.ts` |

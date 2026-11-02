# Operations

For people running genUI as a service. Setup from scratch is in
[getting-started.md](./getting-started.md); every variable is in
[configuration.md](./configuration.md).

## Contents

- [Topology](#topology)
- [Production checklist](#production-checklist)
- [Secrets and rotation](#secrets-and-rotation)
- [Ports, TLS and reverse proxy](#ports-tls-and-reverse-proxy)
- [Operator commands](#operator-commands)
- [The kill switch and the envelope](#the-kill-switch-and-the-envelope)
- [The orphan sweep](#the-orphan-sweep)
- [Log retention](#log-retention)
- [Backup and restore](#backup-and-restore)
- [Data-reset safety](#data-reset-safety)
- [The pre-6.3 boot guard](#the-pre-63-boot-guard)
- [The legacy drop (history, 6.3 X1 / F5)](#the-legacy-drop-history-63-x1--f5)

## Topology

genUI is one Node process (`pnpm --filter @genui/server start`, i.e. `tsx app/main.ts`) that serves the
HTTP API, the built studio (`apps/web/dist`), the built authoring app under `/authoring/`, the locale
catalogues under `/locales/*`, an internal domain MCP server, an optional MCP Apps server and an
optional Slack bot. It needs two Postgres databases: `genui_loom` and `genui_domain`.

### What one process serves

`pnpm build` (= `pnpm -r build`, also what CI runs) builds both browser apps, so one process serves
everything on `GENUI_HTTP_PORT`:

| URL | Serves |
|---|---|
| `/api/*`, `/locales/*` | the API and locale catalogues |
| `/authoring/` | the authoring app (`apps/authoring/dist`); its published, login-free pages are `/authoring/a/:token` |
| `/p/:token` | the chrome-less public page of a published studio dashboard (`embed.html`); `/genui-page.js` is the `<genui-page>` web component |
| anything else | the studio (`apps/web/dist`), with an `index.html` fallback for its hash routes |

```bash
pnpm build                                  # or: pnpm --filter @genui/authoring build
pnpm --filter @genui/server start           # http://localhost:8787/authoring/
```

The authoring app is built with vite `base: "/authoring/"`; its API and locale calls stay absolute
(`/api`, `/locales`) and so are same-origin with no proxy. `index.html` / `public.html` are `no-cache`,
hashed files under `assets/` are `immutable`, and an app route under the prefix falls back to the shell
(a missing file with an extension is a 404). If `apps/authoring/dist` is missing the server logs one
warning at boot, answers `/authoring/` with a 404 page, and keeps running; a dist built later is picked
up without a restart. In dev, `pnpm dev:authoring` serves it at `http://localhost:5174/authoring/`.

**Single node (default).** Leave `GENUI_CLUSTER` unset. SSE fan-out, generation progress and token
revocation are in-memory, and the orphan sweep runs once at boot. Nothing else to configure.

**Several replicas.** Set `GENUI_CLUSTER=1` on every replica. They then share, over Postgres
LISTEN/NOTIFY on the loom database: SSE events, generation progress and token revocations; and the
tool-watch scan single-fires through an advisory lock. Requirements:

- the same `GENUI_AUTH_SECRET` (and, in practice, the same `GENUI_APPROVAL_SECRET` and
  `GENUI_DELEGATION_SECRET`) on every replica, because tokens and grants minted by one are verified by
  another;
- a **direct** Postgres connection for `DATABASE_URL_LOOM` (the bus holds a LISTEN session), not a
  transaction-mode pooler;
- the orphan sweep becomes a staleness threshold instead of an exact rule (see
  [The orphan sweep](#the-orphan-sweep));
- durable timer wakes are lease-owned whether or not clustering is on, so replicas polling the same
  timer store never both pay for one wake. A wake whose replica died leaves an expired lease behind,
  which `loom:recover` acts on.

## Production checklist

- `NODE_ENV=production`. The server then **refuses to start** without `GENUI_AUTH_SECRET` and
  `GENUI_DELEGATION_SECRET`, each at least 16 characters.
- Set `GENUI_AUTH_SECRET`, `GENUI_APPROVAL_SECRET`, `GENUI_DELEGATION_SECRET` to long random values from
  a secret manager, **at least 16 characters each**. A secret that is unset **or shorter than 16
  characters is ignored and silently replaced by an ephemeral per-boot value** (a warning is logged; `GENUI_AUTH_SECRET`
  and `GENUI_DELEGATION_SECRET` also refuse to start in production, because a capability child that
  outlives a restart restores its delegated grants from a ref MACed under the delegation secret). A too-short secret therefore looks set but
  changes on every restart: sessions and in-flight grants die on each boot, and replicas never agree.
- **Turn on real sign-in.** The default `GENUI_AUTH_MODE=open` lets anyone sign in as any known user,
  so it is not for an exposed deployment. Set `GENUI_AUTH_MODE=password` (with `GENUI_BOOTSTRAP_ADMIN`
  for the first admin and `POST /api/admin/users/:id/password` for the rest): the bundled studio,
  authoring and terminal UIs then show a user + password form, and a failed attempt is one generic 401
  that cannot tell an unknown user from a wrong password. Or put your identity provider behind
  `verifyCredential()`, or front genUI with an authenticating reverse proxy. **Password mode has no
  per-user or per-IP login rate limiting or lockout.** Each attempt's scrypt runs off the event loop
  behind a global gate (`GENUI_AUTH_LOGIN_CONCURRENCY`/`_QUEUE`, 429 when full), which bounds the
  damage but is not a limit per caller: rate-limit `POST /api/auth/login` per client IP and per user id at your
  reverse proxy or gateway, and serve genUI over TLS only (the password travels in the request body).
  See [user-guide.md](./user-guide.md#signing-in).
- `GENUI_ADMIN_USERS` set to your admins (the default is the demo user `alice`).
- Real `DATABASE_URL_LOOM` / `DATABASE_URL_DOMAIN` and a changed `GENUI_PG_PASSWORD` (the `.env.example`
  password is public).
- `GENUI_MCP_APPS_TOKEN` and `GENUI_MCP_APPS_PRINCIPAL` if the MCP Apps port is reachable, and
  `GENUI_MCP_APPS_TEMPLATE_PIN`. With no token that port is **unauthenticated**. Or disable it:
  `GENUI_MCP_APPS_PORT=0`.
- Leave `GENUI_ALLOW_SELF_APPROVAL` and `GENUI_LLM_OFFLINE` unset, and do not set `GENUI_VERIFY_STRICT`
  on the running server (CI sets it).
- Run `pnpm loom:doctor` as a pre-deploy gate (see below).
- `GET /api/health` is the readiness probe: 200 when both databases and the MCP tool list answer, 503
  `degraded` otherwise.

## Secrets and rotation

genUI has no multi-key or overlap window: each secret is a single value read at boot, so a rotation is
a restart with a new value. What each one invalidates, from the code:

| Secret | Used for | Rotating it invalidates |
|---|---|---|
| `GENUI_AUTH_SECRET` | Signs bearer tokens (`http/auth.ts`); the key hydration handle revisions are HMACed under; the key restricted placeholders' opaque aliases derive from; the internal domain-MCP secret | **Every signed-in session**: all tokens fail verification and users sign in again (the SSE stream too). Handle revisions change, so clients re-ask each handle once. Placeholder aliases and fingerprints change. The domain-MCP secret is re-derived on both sides of the same process, so it only matters if a second process borrows the server (then restart them together). It does **not** touch share links, published page tokens, stored dashboards, or applications' viewer-token secrets. |
| `GENUI_APPROVAL_SECRET` | HMAC envelope on the resume that settles an approval gate (K12.2) | Grants live 60 seconds, are minted and consumed inside one vote call and never reach the log, so only a vote in flight during the restart can fail (the voter retries). Pending approvals and recorded votes are unaffected. |
| `GENUI_DELEGATION_SECRET` | Signs the delegation token a capability child execution carries (K12.4) | Tokens of capability children in flight. Children are durable and can outlive a restart; loom re-derives the mint on recovery, but replicas that disagree on the secret will refuse each other's children. Rotate in a quiet window (`pnpm loom:census` shows what is in flight) and restart all replicas together. |
| An application's viewer-auth secret (console, *Viewer access*) | Verifies per-viewer tokens on a published page's hydrate | Every embed token minted with the old secret (401 until your backend mints with the new one). Per application; write-only in the console. |
| `GENUI_MCP_APPS_TOKEN` | Bearer for the MCP Apps server and the `/t/<token>` connector URL | Every configured host or connector URL; update them. |
| `SLACK_BOT_TOKEN` / `SLACK_APP_TOKEN` | Slack Socket Mode | The bot reconnects after restart with the new tokens. |
| `GEMINI_API_KEY` | Model calls | Nothing stored; a restart picks up the new key. |
| Postgres password | `DATABASE_URL_*`, `GENUI_PG_PASSWORD` | `ALTER ROLE genui PASSWORD '...'`, update both URLs, restart. |

Recommended rotation of `GENUI_AUTH_SECRET` on a fleet: schedule a short window, change the value on all
replicas, restart them together (a rolling restart works but leaves a window in which tokens minted by
a new replica fail on an old one). Tell users they will be signed out.

Every secret above must be **at least 16 characters**. A shorter value is ignored without an error and
an ephemeral per-boot value is used instead, so rotating to a short value "works" until the next restart
invalidates everything. Check the boot log for the ephemeral-secret warning after every rotation.

`.env` files hold these secrets: never print, commit or attach them. `.env` is git-ignored.

## Ports, TLS and reverse proxy

The server speaks plain HTTP; terminate TLS in front of it. Defaults are in
[getting-started.md](./getting-started.md#ports-and-databases); expose only the HTTP port (`GENUI_HTTP_PORT`, 8787)
and, if used, the MCP Apps port (8789). The internal domain MCP server (8788) binds loopback
(`GENUI_MCP_HOST`) and must not be exposed; a non-loopback bind logs a warning because its secret is
a replayable bearer header over plain HTTP.

Notes for the proxy:

- **SSE.** `GET /api/events` is a long-lived `text/event-stream`. Disable response buffering and raise
  or remove the idle read timeout for that path. The browser `EventSource` cannot set headers, so the
  token rides in `?token=`: keep that query string out of proxy access logs.
- **Server timeouts.** Request timeout 60 s, headers timeout 30 s, keep-alive timeout 65 s. Keep the
  proxy's upstream keep-alive idle time below 65 s to avoid reused-connection resets. A request body
  is capped at 2 MB.
- **Framing and CORS.** The public routes (`/api/public/*`, `/p/:token`, `/genui-page.js`,
  `/locales/*`) are meant to be embedded cross-origin: they send `Access-Control-Allow-Origin: *` and
  `Content-Security-Policy: frame-ancestors *`. The authoring app is served with
  `frame-ancestors 'none'`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`, because its
  published page carries a capability token in the path. A proxy should not override these.
- **Forwarded headers.** The server does not interpret `X-Forwarded-*`; it needs no trusted-proxy
  setting.
- **Public origin.** Set `GENUI_PUBLIC_ORIGIN` to the external URL so Slack's "Open live dashboard"
  button points somewhere reachable.
- **MCP Apps through a tunnel.** The token may ride in the URL path (`/t/<token>`), so treat the
  tunnelled port as public and prefer a header where the host supports one.

## Operator commands

Loom front doors (plus the retention pass, which is genUI's own), all resolving their stores from `apps/server/app/config.ts` (run from
`apps/server`; the loom database must be reachable):

```bash
pnpm loom:doctor                 # pre-flight: flow graph, verify, timers, wake ownership, keys
pnpm loom:census                 # what is in flight, by age, and whether anything owns it
pnpm loom:recover                # dry run: what a recovery pass WOULD re-drive
pnpm loom:recover -- --apply     # re-drive executions whose lease expired
pnpm loom:retention -- --ttl 90d # dry run of log retention (read the Log retention warning first); add --apply to delete
```

Run `loom:recover -- --apply` with the **production environment**, `GENUI_DELEGATION_SECRET`
included. It loads `app/config.ts`, whose child supervisor restores a recovered capability child's
grants from a ref MACed under that secret. From a shell without it (and without `NODE_ENV=production`,
so nothing refuses), the secret is a fresh random value, no child's ref verifies, and every
re-driven child has all its effects denied: the work is lost, not escalated.

`doctor` is the CI gate: every check that reads the composition runs against the real one, so a
skipped check means an input genuinely is not wired, not that the config was never loaded. Two are
skipped by design (no agent memory store, no encrypting store), which is what "2 could not run" means.
Verify carries no coverage advisory: every flow's runner body is analysed, including the two pure ones
(`apply-authoring-operation`, `presubmit`, whose runners never touch `ctx`), which loom's compiler
reported as "no runner-body analysis" until loom #573 kept an empty reach for a runner it read. Its one
warn is `tool-watch`'s `read` effect class over an effect that declares no class. What the reach
analysis cannot follow, `capabilities/grants.test.ts` covers by import closure instead.

Durable timer wakes are **lease-owned**: a replica claims an execution before resuming it, so under
`GENUI_CLUSTER=1` a wake runs once rather than on every replica polling the timer store, and a wake
whose replica died leaves an expired lease behind as evidence. That evidence is what `recover` acts on.
It does not reach a run nothing ever leased: an HTTP-started generation whose server died mid-run (loom
does not yet lease whole runs, loom #408). `census` reports those under `no lease at all`.

`recover` is dry by default and only re-drives under `-- --apply`; `-- --stale 15m` narrows the
candidate set further.

## The kill switch and the envelope

Two protections against a runaway run, both on loom's effect path, so they apply to every flow, agent
turn and capability child without those knowing about them.

**The envelope** (sizing and environment variables: [configuration.md](./configuration.md#execution-envelope-budget-rate-limit-spawn-kill-switch))
refuses the next effect of an execution that has spent its token budget, refuses model requests past a
per-process rate (to protect the Gemini quota; N replicas allow N times the rate), and stops a capability child nested too deep. A user
sees a plain sentence ("This request used more of the model budget than one run is allowed ...", "The
model is receiving too many requests right now ...") and the log carries a durable `QUOTA_EXCEEDED` or
`SAFETY_BLOCKED` fact. Refusals are never retried and **never answered with the offline provider**:
the offline fallback is for Gemini being down, and a refusal is a decision.

**The kill switch** is the operator's stop. It is an admin-only API (`GENUI_ADMIN_USERS`), beside the
other `/api/admin/*` routes. The flags live in the `app.kill_switch` table, so a stop reaches every
replica within `GENUI_KILLSWITCH_TTL_MS` (2 s) and survives a restart. There is no env var for it on
purpose: that would need the restart a kill switch exists to avoid.

```bash
# who is stopped right now
curl -H "authorization: Bearer $TOKEN" $GENUI/api/admin/kill-switch

# stop one flow: its NEXT effect is refused. The key must be a registered flow id (400 otherwise,
# listing them): run-workflow, generate-dashboard, refine-dashboard, repair-experience, ...
curl -X POST -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"scope":"workflow","key":"run-workflow","reason":"agent loop burning quota"}' \
  $GENUI/api/admin/kill-switch/stop

# lift it
curl -X POST ... -d '{"scope":"workflow","key":"run-workflow"}' $GENUI/api/admin/kill-switch/resume
```

Scopes: `workflow` (one flow id) and `system` (everything, no `key`). `tenant`, which loom has, is
refused with a 400: genUI principals carry no tenant, so it would never match.

**To stop agents, stop `run-workflow`.** The agent loop runs inside that flow, so this also stops
everything else it runs: ask-the-data, wizards and workflow-driven generation. Direct generate and
refine run as their own flows (`generate-dashboard`, `refine-dashboard`) and need their own stop; a
capability child runs under its own flow id, not its parent's. Read these limits before reaching for it:

- It refuses the **next effect**. An effect already in flight finishes, and a stopped execution is not
  cancelled: it fails at its next effect. To end it, cancel it as usual.
- `system` stops **every** effect, including the data reads that serve published dashboards. For an
  LLM or agent runaway, stop the `workflow`.
- `GET` shows what is engaged. A stop for a flow id that is not registered is refused, so a typo
  cannot look like a stop.
- Every stop and resume is logged with the admin's id (`[genui] kill switch STOPPED by ...`).
- Effects never wait on the database for this check: they use the last snapshot and a background
  refresh (1.5 s query timeout). If the table has been unreadable for 30 s (or was never readable
  since boot) effects are refused (fail closed) and users are told administrative controls are
  temporarily unavailable, not that an administrator paused the feature.
- A stop/resume answers 200 once the write has committed, even if this replica's reload failed (it is
  logged; the next refresh picks the flag up).

## The orphan sweep

Runs that the census cannot reach are handled by genUI's own **orphan sweep** at boot: every execution
is consumed by the request that started it, so a run the previous process left `running` has nobody
left to read its result, and re-driving it would only spend model quota. The sweep **cancels** it
instead: durable, audited with a reason, fenced so a zombie cannot write, and the census stops counting
it.

- On a single node the rule is exact (newest event predates this boot).
- Under `GENUI_CLUSTER=1` it reads the run's **heartbeat lease** (loom ADR 0130 D11) as evidence, applied
  at boot and every `GENUI_ORPHAN_SWEEP_MS` (default 10 min; `0` means boot only):
  - a **live** lease (unexpired on the lease store's own DB clock) means the run is **not** an orphan,
    however long it has been idle, so a slow but live run on another replica is never cancelled;
  - an **expired** lease means the driver stopped renewing for a full TTL (30 s): the run is cancelled
    as soon as the run has also been silent for 2 lease TTLs (60 s), with no wait for the staleness threshold (the silence floor protects a live run driven without a lease);
  - **no lease** (a driver that died in loom's first ~10 s lazy-acquire window, `acquire: "lazy"` in
    `app/config.ts`, or a run from before leases) falls back to staleness: no event for
    `GENUI_ORPHAN_STALE_MS` (default 15 min).

  The sweep claims the lease before cancelling, so a node that resumes the run in between wins and the
  run is left alone (logged as "held by a live owner"). A lease-store read error leaves the run untouched
  (fail closed), and for one TTL after the store recovers expired leases are not yet trusted. With
  heartbeat disabled, a `onStoreError: "continue"` keeper, or a lease store that is not cluster-visible, the rule is the staleness threshold alone. A run this process drives is never claimed, and a cancel that fails leaves the lease to expire (so the next sweep retries on the evidence). The sweep only ever cancels; it never
  re-drives.
- `GENUI_ORPHAN_SWEEP=0` turns it off.
- It runs after the listener is up, detached, folds one execution at a time with a yield each batch, and
  is incremental (only executions touched since the last complete sweep's watermark), so it does not
  slow live traffic. Until retention is enabled the scan still folds every execution it has not seen,
  and the log keeps growing.

A separate hourly retention sweep collects the stored Experience versions and blobs of deleted
dashboards that no checkpoint references (left by a crash between two steps).

## Log retention

loom's Postgres event log keeps every execution genUI ever ran. Retention deletes the finished ones
after a TTL. It is **off by default**: with `GENUI_RETENTION_TTL` unset nothing is deleted and the
server behaves as before.

> **Deletion cost.** Each deletion appends one audit fact to loom's `__loom_lifecycle__` stream. Before
> loom `5bb5b133` that append read the whole stream first, so a deletion's cost grew with the total ever
> deleted and a large first pass could hit the 15 s `statement_timeout`. loom now sequences the fact from
> the stream tip (an indexed `MAX(sequence)`), so every deletion costs the same however long the stream
> is, and enabling retention on a large existing log is safe. The per-pass cap
> (`GENUI_RETENTION_MAX_PER_PASS`, default 500) stays: it bounds how long one pass holds the lock and how
> much it deletes before an operator can look at the log.

**What is never deleted.**

- Anything not finished: a parked gate (ask, wizard) or a running execution is not a candidate.
- **Approval and promotion evidence.** Every `approval-<id>` execution, and any execution an
  `app.approvals` row names, is pinned for good. Its log holds `APPROVAL_GRANTED`, the authenticated
  record of who approved a promotion; the votes table alone does not carry that. loom refuses kernel
  event kinds in `pinByEventTypes`, so this is an execution pin (`apps/server/app/retention.ts`),
  checked both by `app.lifecycle` (`config.ts`) and by the sweep itself.
- An orchestration child whose **recorded** parent (read from the child's first event) is still live,
  including a parent re-opened after failing. This is loom's default `awaitedByParent` pin (loom
  `ca14242a`, ADR 0145). It is durable, so it holds in `pnpm loom:retention` too, where no supervisor
  holds in-memory state. Such children are kept past the TTL until the parent ends, then reclaim
  normally, so dry runs show more "pinned" while parents are suspended. A perpetual (continued) child
  keeps only a few generations (about 2·log2(H)+2, at most 32). When the pin cannot decide (an
  unreadable parent or child), it keeps the child and warns once with an `awaitedByParent:` prefix.
  `app.supervise` (loom's `pinParkedChildren`) is still registered as the in-process layer.
- A parent with a live fork.

Everything else genUI reads lives in its own `app.*` tables (dashboards, checkpoints, the published
checkpoint, shares, experiments, chat, versions, the authoring op log), not in the loom log. Each run's
result is consumed by the request that started it, so a finished run is dead weight once that request
returns; the 1 h floor on the TTL keeps the sweep clear of that window.

**Enabling it.**

```bash
GENUI_RETENTION_TTL=90d                # 36h, or milliseconds; at least 1h; `off` disables
GENUI_RETENTION_MAX_PER_PASS=500       # HARD cap on deletions per pass (see the warning)
GENUI_RETENTION_SWEEP_MS=21600000      # every 6 h; the first pass runs 5 min after boot
```

A bad value aborts boot, so a typo cannot leave a deployment silently un-retained. Each pass logs
`[genui] retention (boot|periodic): N examined, reclaimed N, pinned N, ...` and says so when the cap
stopped it (the next pass continues).

**What a pass costs.** loom's Postgres schema has no executions table, no status column and no index on
time; the only index is `(execution_id, sequence)`. So the scheduled pass walks the log by **keyset** over
execution ids: each query reads at most 250 ids and one index tip event per id, so none can reach the 15 s
`statement_timeout` however large the log is. A pass examines at most 5000 executions, saves where it
stopped (`app.retention_cursor`) and the next pass resumes there, wrapping to the start at the end of the
log. A full cycle therefore reads every execution once (a tip read each, plus a fold of each one idle past
the TTL), spread across passes: a pinned approval or a gate parked for good is re-judged once per cycle,
not once per pass. It is serial and yields to the event loop every batch.

**Cycle length, stated plainly.** A full cycle takes about *executions / 5000* passes. At the default
6 h sweep that is about 4 passes a day, so 1,000,000 executions take ~200 passes, **roughly 50 days**,
before the walk has judged every run once. Lower `GENUI_RETENTION_SWEEP_MS` (minimum 60000) to go faster.
A pass that stops at the deletion cap, or a long cycle, slows how quickly space is reclaimed; it never
affects safety: nothing is deleted without `evaluate` and the pins agreeing, whenever the run is reached.

**A wedged walk.** If a scan page fails every time (say a statement timeout on one pathological
execution), the pass logs `aborted` and the next one retries at the same cursor. After 3 aborts in a row
at one cursor the walk logs `retention: the walk is STUCK at cursor ...` with that cursor and skips past
the failing page. The skipped executions are simply judged on the next cycle; the skip deletes nothing.

The pass always holds a Postgres advisory lock for its whole run, on a single node too: one process works
(a replica, or the operator's `--apply`), the others log `skipped` / exit 3, and a process that dies releases
it with its connection. The lock is a **session** lock on one pooled `appDb` connection (one of the 12) that sits idle
for the pass. It needs a direct or session-mode connection: behind transaction-mode PgBouncer the lock
would not hold across statements, and a pass could overlap another. Point `DATABASE_URL_LOOM` at Postgres
directly (or a session-mode pooler).

**Preview before enabling, and verify after.** Run from `apps/server` with the production environment:

```bash
pnpm loom:retention -- --ttl 90d           # DRY: what would be reclaimed (up to the cap) and held by a pin
pnpm loom:retention -- --ttl 90d --apply   # delete, up to the cap; re-run if it says it stopped at the cap
pnpm loom:retention -- --ttl 90d --max 50  # a smaller cap for this run
```

It walks the whole log from the start (no cursor), prints one line, e.g. `412903 examined, would reclaim
500, pinned 36, not terminal 997, STOPPED AT THE DELETION CAP (the next pass continues)`, and reads every
execution once, so on a big log a dry run takes a while. The dry run uses loom's own `evaluate`, the same
gates the apply consults, and counts against the same cap, so the two agree. `--apply` takes the same
advisory lock as the server's sweep: if the server holds it the script says so and exits `3` without
changing anything. Exit status `1` means some execution failed (it is retried next pass). `--ttl` falls
back to `GENUI_RETENTION_TTL`; with neither, it refuses.

**Use `pnpm loom:retention`, not `loom retention run --policy`.** loom's CLI builds its own lifecycle
from the stores and cannot know this app's pins, so it would delete approval evidence.

To verify after an apply: re-run the dry command (the reclaimed count should be 0 or capped, and `pinned`
unchanged), confirm the approvals you care about still have their run
(`SELECT count(*) FROM events WHERE execution_id LIKE 'approval-%'`), and note that each deletion leaves an
`EXECUTION_DELETED` fact on loom's lifecycle stream, which is the audit trail of what was removed (and the
stream the warning above is about).

**What is deliberately not done.**

- **Compaction is not enabled.** It rewrites live logs into checkpoints and loom refuses it without an
  archive store (`postgresStorage()` supplies one). Nothing in genUI is long enough to need it, so
  there is no policy for it and nothing calls it.
- **Snapshots are not pruned separately.** loom deletes an execution's snapshots with it, and genUI saves
  them only when a run suspends, so a surviving run has a handful. A separate prune pass could only reach
  runs that stay, and would cost a log read per run per cycle for nothing, so there is no policy section
  and no setting for it.
- **Executions are deleted, not archived.** No retention archive is configured, so what the sweep removes is
  gone; take a database backup first if you want a copy.

## Backup and restore

State lives in two Postgres databases; back up **both**. Everything durable about dashboards, including
the content-addressed Experience and reshape-script blobs, is in `genui_loom` (loom's event log plus the
`app` schema). `genui_domain` holds the tools' data (the seeded demo data in a demo install, whatever
your real tools read in a deployment).

A `pg_dump` of one database is a consistent snapshot, so no downtime is needed. Use the custom format:

```bash
export PGHOST=db.example.internal PGPORT=5432 PGUSER=genui PGPASSWORD=...   # or use ~/.pgpass
stamp=$(date +%Y%m%d-%H%M%S)
pg_dump -Fc -f "genui_loom-$stamp.dump"   genui_loom
pg_dump -Fc -f "genui_domain-$stamp.dump" genui_domain
```

Restore into **new, empty** databases, never over a live one:

```bash
createdb -O genui genui_loom_restored
createdb -O genui genui_domain_restored
pg_restore --no-owner --role=genui -d genui_loom_restored   "genui_loom-$stamp.dump"
pg_restore --no-owner --role=genui -d genui_domain_restored  "genui_domain-$stamp.dump"
```

**Loom's event store carries a trigger function and a sequence that must survive the restore.** From
loom's Postgres migration (`plugins/postgres/src/schema.ts`, loom ADR 0129): `events` gets an
`incarnation` column filled by a `BEFORE INSERT` row trigger (`trg_events_incarnation`) that calls
`events_assign_incarnation()`, a **`SECURITY DEFINER`** function (pinned `search_path`, `EXECUTE`
revoked from `PUBLIC`) which calls `nextval` on the schema-qualified sequence `events_incarnation_seq`
in the same schema as `events`. A full `pg_dump` includes the column, trigger, function and sequence
(with its position), so a plain restore recreates them. What matters is ownership: `SECURITY DEFINER`
runs as the function's owner, and that owner needs `USAGE` on the sequence. With
`--no-owner --role=genui` everything is created by, and owned by, `genui`, which is consistent, and the
migration on the next boot only rewrites the function when it is missing or of an older version, so it
will not repair a wrong owner. **We have not verified this restore path end to end for that function.**
Verify it on the scratch restore: `\df+ events_assign_incarnation` (owner `genui`, security definer),
`\ds events_incarnation_seq` (owner `genui`), and `\d events` (the trigger is listed); then start the
server against it and create an execution (a new dashboard run) to prove an insert gets an incarnation.
If you restore as a different role than the one the server connects as, grant that role `INSERT` on
`events` only; do not grant it the sequence, the definer function covers it.

Then point `DATABASE_URL_LOOM` / `DATABASE_URL_DOMAIN` at the restored databases and start the server.
Check: the boot log shows no refusal, `GET /api/health` is 200, `pnpm loom:doctor` passes, and
`pnpm loom:census` shows what you expect in flight. Executions that were running at dump time are
retired by the [orphan sweep](#the-orphan-sweep) on first boot.

Notes:

- The two dumps do not need to be taken at the same instant: `genui_domain` is read by tools, not
  referenced by the log.
- A dump from before the 6.3 release is refused at boot; see the next section.
- The local cluster at `~/.genui/pgdata` (`pnpm db:local:start`) is a development convenience. Back it up
  with `pg_dump` like any other database, not by copying the data directory while it runs.
- **Rehearse a restore before you need one.** An untested backup is a hope. Restore both dumps into scratch
  databases (`genui_restore_check`), run the checks above including the trigger/sequence checks and
  one real execution, then drop them. Repeat after a genUI or loom upgrade.

## Data-reset safety

- **`pnpm db:setup` is re-runnable.** It resets the `genui` role's password, creates missing databases,
  runs `CREATE TABLE IF NOT EXISTS` for the foundational app tables and re-upserts the demo users, and
  **drops and recreates only the demo domain tables** in `genui_domain`. It never touches
  dashboards, checkpoints or the event log in `genui_loom`. Do not run it against a database whose
  domain tables hold real data: it will replace them with the demo seed.
- **Tests never touch your databases.** Unit runs point every database URL at an unreachable address.
  Integration and e2e runs create their own scratch pair (`genui_intl_*` / `genui_intd_*`,
  `genui_e2el_*` / `genui_e2ed_*`) and drop it at the end; the destructive helpers refuse any database
  that is not a scratch one, before sending a statement. See
  [getting-started.md](./getting-started.md#databases). Do not point `TEST_DATABASE_URL_*` at a database
  you care about expecting it to be used directly: it only names the *server* the scratch pair is
  created on.
- Never run ad-hoc `DROP` / `TRUNCATE` against `genui_loom`: the event log is append-only evidence and
  checkpoints reference blobs by address. Fix state through the application, and take a dump first.
- `genui_loom` also holds `app.legacy_archive`, `app.drop_state` and `app.schema_migrations` (see
  below); the test harness never truncates them.

## The pre-6.3 boot guard

`apps/server/app/main.ts` runs `assertNoLegacyObjects` (`app/store/legacyGuard.ts`) FIRST, before any
schema migration, sweep or listener. A database that still holds `app.blueprint_versions`, or the
`public_layout` / `private_manifest` columns of `app.checkpoints`, is refused: **exit code 1, nothing
changed**.

```text
[genui] REFUSING TO START: this server cannot open a pre-6.3 database; restore it with a 6.3-era release and run the drop first.
        The database still holds the legacy model: app.blueprint_versions, app.checkpoints.public_layout, ...
        This start changed nothing.
```

It fails closed: any other failure here (for example an unreachable database) also stops the start.

**What to do on that message.** You are pointing a post-6.3 server at a database that predates the
legacy removal: typically an old backup restored over, or into, a migrated database, or an estate that
never ran the drop.

1. Stop. Do not try to hand-edit the objects away: the data in them was never converted.
2. Confirm which database the server is using (`DATABASE_URL_LOOM`), and whether you meant to restore a
   different one. A common cause is restoring an old dump into the live database name.
3. If you need that old data, restore the dump into a **new** database and run a **6.3-era release**
   (the 6.2 line) against it, completing the conversion and drop there. This release has no code that
   reads or converts the old shapes.
4. Otherwise restore a recent post-6.3 dump (see [Backup and restore](#backup-and-restore)) or start from
   a fresh baseline (`pnpm db:setup`).

The guard is proved at process level by `apps/server/test/legacy-guard.itest.ts` and unit-tested in
`app/store/legacyGuard.test.ts`. `app.checkpoints.version_hash IS NULL` now only means an archived
checkpoint, which the viewer routes answer with 410.

## The legacy drop (history, 6.3 X1 / F5)

The pre-6.2 world (the table `app.blueprint_versions` and the columns `app.checkpoints.public_layout` /
`private_manifest`) was removed from the shared local database `genui_loom` by a one-time, irreversible
migration on **2026-10-12**, and the migration code was then deleted (F5): the rehash and dashboard
conversions, the drop and its CLI, the `migrate:status` readiness tooling, the signed waivers and the
vendored `Legacy*` model are gone from the tree. Nothing reads or writes the old shapes any more, and a
fresh baseline never had them.

What remains, and why:

- **The post-drop baseline** (`store/migrate.ts`, `scripts/app-tables.sql`), including the `v_` CHECK
  constraints (`store/newHashChecks.ts`): a version pointer can only ever be `sha256:<64 hex>`.
- **`app.legacy_archive` and `app.drop_state`**: read-only history the drop left in `genui_loom` (0
  archived rows; the freshness nonce). No code creates or reads them, a fresh baseline does not have
  them, and the test harness (`resetAppTables`) never truncates them or `app.schema_migrations` (which
  holds the drop's record).
- **The pre-6.3 boot guard** (`store/legacyGuard.ts`, run FIRST in `app/main.ts`, before any schema
  migration): see the previous section. The legacy boot guard is the single gate: the per-route
  authoring readiness check (`authoringReady`) was deleted.

**Where the backups of the drop live** (on the maintainer's machine only; neither is committed): the
JSON export at `~/genui-legacy-export-2026-10-12/` (`MANIFEST.json`, two empty `.jsonl` files: the
estate held no legacy rows) and the custom-format dump at `~/genui-legacy-pgdump-2026-10-12.dump` (taken
right after the export, so it holds the export's nonce). To go back: restore the dump into a NEW
database and deploy the 6.2 release (6.3 has no code that re-ingests the legacy data). The full runbook
and the drop's design are in this repo's history (`git log -- apps/server/app/store/migrations`).

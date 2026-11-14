# GenUI — Generative UI Platform

Natural-language intent → LLM-composed dashboards over MCP tools → compiled deterministic blueprints
(LLM-free reloads) → refine, share, fork.

Built on the [loom](../loom) framework and the [loom-ui](../loom-ui) experience runtime (both
unpublished; consumed via pnpm `link:` from sibling checkouts). A dashboard or an authored blueprint is
a sealed loom-ui **Experience**; genUI has no private view model of its own (the legacy layout and
manifest model, `gx-*` elements, `@genui/ui-sdk`, `widgets-lit` and `renderer-terminal` were removed in
6.3 and are held gone by the fitness tests in [TESTING.md](./TESTING.md#fitness-guards)). loom is
pinned through loom-ui's own `LOOM_REF`; do not pin it separately.

## What it does

- **Customer self-service.** A prompt (or a PRD, a form, a wizard) becomes a dashboard that renders
  progressively; refine it in chat or with the visual editor, scrub its history, share it live
  (region-RBAC-aware) or as a frozen snapshot, fork and remix it. Schema drift is repaired
  automatically.
- **Developer authoring.** Draft → publish lifecycle, multiplayer drafts with review and co-edit links,
  no-code data remapping, schema-driven pin-comments, native A/B tests, code generation for legacy
  codebases, and a separate authoring app with version-controlled blueprints (fork, rebase, merge) and a
  two-person approval gate.
- **Embedding.** Publish a page to a login-free link; iframe it or mount the `<genui-page>` web
  component, optionally scoped per end-user (SSO viewer tokens).
- **Chat surfaces.** A Slack bot (a sentence in, a dashboard back) and an MCP Apps server that renders
  published dashboards inline in Claude, Copilot or Goose.
- **Localization.** The chrome and generated content are translatable; catalogues ship independently
  of releases.
- **Operations.** Durable executions on a Postgres event log, loom pre-flight (`doctor`), in-flight
  census and recovery, an orphan sweep, optional multi-replica clustering.

## Documentation

| Read this | For |
|---|---|
| [docs/getting-started.md](./docs/getting-started.md) | Prerequisites, sibling checkouts and pins, build order, Postgres, ports and databases, running and testing, troubleshooting |
| [docs/user-guide.md](./docs/user-guide.md) | Signing in, generating, refining, sharing and roles, publishing, embedding and SSO, filters, approvals, Slack, MCP Apps |
| [docs/configuration.md](./docs/configuration.md) | Every environment variable: default, production need, secret, where it is read |
| [docs/operations.md](./docs/operations.md) | Topology, secrets and rotation, proxy and TLS, `loom:doctor` / census / recover, backup and restore, the legacy boot guard |
| [TESTING.md](./TESTING.md) | The test pyramid (unit, integration, e2e, prober), harnesses, the fitness guards |
| [apps/server/README.md](./apps/server/README.md) | The server: request path, storage, retention, hydrate, repair |
| [locales/README.md](./locales/README.md), [packages/i18n/README.md](./packages/i18n/README.md), [docs/localizing-generated-ui.org](./docs/localizing-generated-ui.org) | Localization: catalogues, the i18n package, generated content |

## Stack

- **Runtime**: loom durable workflows (Postgres event log), MCP tools, QuickJS sandbox for reshaping
  scripts.
- **LLM**: live Gemini (`gemini-2.5-flash` by default) via loom's GeminiProvider, with a deterministic
  offline provider for no-key and hermetic runs.
- **Databases**: Postgres 17 locally. `genui_loom` (durable log and app tables) and `genui_domain`
  (seeded sales and inventory demo data).
- **Frontend**: Lit + Vite. The loom-ui renderers (`@loomwork/ui-renderer-lit`,
  `@loomwork/ui-renderer-terminal`) draw the compiled Blueprint, and `@genui/client` (HTTP client, signals,
  the loom-ui hydration facade) feeds them with priority-batched hydration. Per-widget hydration state
  is a slice of one loom projection, so one widget's data resolving re-renders only that widget, shared
  identically by the web canvas and the terminal surface.
- **Surfaces**: the Lit web app (`apps/web`), the authoring app (`apps/authoring`), and a live terminal
  studio (`apps/tui`, `genui-tui`) on the same `@genui/client`. For live server push (SSE), Node needs a
  global `EventSource`: run the terminal studio with `--experimental-eventsource` (the package scripts
  do); without it the client degrades gracefully to a one-shot render.

## Quick start

Needs `../loom` and `../loom-ui` checked out at their pins and built, Node 22, pnpm 10.10.0 and
Postgres. Details and the pins are in [docs/getting-started.md](./docs/getting-started.md).

```bash
cp .env.example .env           # leave GEMINI_API_KEY empty for offline mode
pnpm install && pnpm build:libs
pnpm db:local:start            # dedicated Postgres on :5433
PGPORT=5433 pnpm db:setup      # create the role + databases, load tables and seed
pnpm dev                       # server :8787, web :5173
```

Demo users: **Alice** (all regions) and **Bob** (EMEA only), used to demonstrate RBAC-aware live
blueprint sharing.

Production serves everything from one process: `pnpm build`, then `pnpm --filter @genui/server start`
serves the API and `/locales/*` on `GENUI_HTTP_PORT`, the authoring app at `/authoring/` (published
pages at `/authoring/a/:token`), the public embed at `/p/:token`, and the studio for anything else.
More in [docs/operations.md](./docs/operations.md).

## Workspace

| Package | Purpose |
|---|---|
| `apps/server` | The loom app: flows, MCP domain server, HTTP + SSE API |
| `apps/web` | Lit + Vite frontend (imports one loom pkg, `@loomwork/projection-runtime`, transitively via the client's reactive signals; vite interops its CJS) |
| `apps/authoring` | The authoring app: version-controlled blueprints, governance, served at `/authoring/` |
| `apps/tui` | The terminal studio (`genui-tui`) |
| `packages/shared` | Public UI schema contract (opaque-handle boundary) |
| `packages/client` | `@genui/client`: the HTTP client, signals, the loom-ui hydration facade over `/api/hydrate`, the display projection and the shared locale picker (`@genui/client/locale-picker`) |
| `packages/i18n` | `@genui/i18n`: the isomorphic localization runtime (browser, server, terminal) and the extraction CLI |

## Testing

```bash
pnpm test              # unit (hermetic, no DB)
pnpm test:integration  # integration (real Postgres, its own scratch databases)
pnpm test:e2e          # Playwright browser journeys
pnpm probe <url>       # synthetic prober against a running instance
```

See [TESTING.md](./TESTING.md) for the layers, the harnesses, how to add tests, and the fitness guards
that hold the architecture in place.
